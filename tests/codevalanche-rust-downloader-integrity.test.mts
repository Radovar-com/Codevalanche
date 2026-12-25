/**
 * TypeScript grader for the Rust downloader+integrity satellite
 * (`desktop/native/rust/downloader`, owner decision
 * `docs/decisions/2026-08-06-rust-adoption-owner-decision.md`, ladder Level 3).
 *
 * This suite exists because the Rust crate's own tests and the Rust crate share
 * an author. Here the origin server, the SHA-256 implementation, and the frame
 * reader are all Node's — three independent second opinions:
 *
 *  1. `node:crypto` computes every expected digest. If the hand-written
 *     `codevalanche-sha256` disagreed with it on a single byte of 300 KiB of random
 *     data, the happy-path test could not pass.
 *  2. The origin is a `node:http` server, so the truncation / corruption /
 *     resume properties are re-proven against a completely different server
 *     implementation than the Rust test origin — a shared bug between client
 *     and server cannot hide both times.
 *  3. The NDJSON frames are parsed here as data, so the wire contract is
 *     graded as a contract rather than as an internal Rust enum.
 *
 * No network. No real model host. No multi-gigabyte artifact: truncation,
 * corruption, and offset accounting are identical at 300 KiB and at 30 GiB.
 *
 * If the release binary is absent the suite BUILDS it, and a build failure is a
 * failure. It used to skip explicitly instead, with the recipe in the message —
 * honest to read, and still `pass 1 / skipped 12` at exit 0 to anything that
 * reads exit codes.
 */

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"

import { ensureRustBinaryBuilt } from "./helpers/rustBuildOrFail.mts"

// One workspace holds every crate, so Cargo writes to its target folder and only this package is built.
const rustWorkspaceDir = path.join(process.cwd(), "desktop", "native", "rust")
const downloaderExe =
  process.env.CODEVALANCHE_RUST_DOWNLOADER_EXE ??
  path.join(rustWorkspaceDir, "target", "release", process.platform === "win32" ? "codevalanche-downloader.exe" : "codevalanche-downloader")

/**
 * There is no unavailable case left.
 *
 * This used to compute a skip reason whose text began "SKIPPED EXPLICITLY (not
 * silently)" — an honest sentence, and precisely the trap. Measured on this
 * repository: `pass 1 / skipped 12`, exit 0. A human reading the message learns
 * the truth; a gate reading the exit code learns the opposite, and the gate is
 * what decides whether a release is green.
 *
 * The binary is now built on demand and a build failure FAILS the suite. An
 * explicit CODEVALANCHE_RUST_DOWNLOADER_EXE override is still honoured — pointing at
 * a binary is a deliberate act, unlike forgetting to build one.
 */
if (process.env.CODEVALANCHE_RUST_DOWNLOADER_EXE) {
  assert.ok(
    existsSync(downloaderExe),
    `CODEVALANCHE_RUST_DOWNLOADER_EXE names ${downloaderExe}, which does not exist. ` +
      "An override pointing at a missing file is a configuration error, not a reason to skip.",
  )
} else {
  ensureRustBinaryBuilt({
    label: "the Rust downloader integrity suite",
    workspaceDir: rustWorkspaceDir,
    binaryPath: downloaderExe,
    cargoArgs: ["-p", "codevalanche-downloader"],
  })
}
/** Kept so the `{ skip }` option stays a single reviewable place; it is now never a string. */
const downloaderUnavailable: string | false = false

const DOWNLOAD_PROTOCOL_VERSION = 3
const ARTIFACT_BYTES = 300 * 1024
const CHILD_TIMEOUT_MS = 30_000

/** Every temp dir and server this suite creates, torn down in `after`. */
const openServers: Server[] = []
const tempDirs: string[] = []

after(() => {
  for (const server of openServers) server.close()
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

type Fault =
  | { kind: "none" }
  /** Deliver `sent` bytes of a full-length body, then close gracefully (FIN). */
  | { kind: "truncate"; sent: number }
  /**
   * Deliver `sent` bytes, then RESET the connection (RST). The client sees a
   * read ERROR rather than end-of-body — a materially different code path, and
   * the more common one when a real network drops a large download.
   */
  | { kind: "truncateReset"; sent: number }
  | { kind: "corrupt"; index: number }

type Origin = {
  url: (p: string) => string
  requestCount: () => number
  rangeStarts: () => number[]
  close: () => void
}

async function startOrigin(body: Buffer, fault: Fault): Promise<Origin> {
  let requests = 0
  const rangeStarts: number[] = []

  const server = createServer((req, res) => {
    requests += 1
    const rangeHeader = req.headers.range
    const match = typeof rangeHeader === "string" ? /^bytes=(\d+)-/.exec(rangeHeader) : null
    const start = match ? Number(match[1]) : 0
    if (match) rangeStarts.push(start)

    let payload = body.subarray(start)
    if (fault.kind === "corrupt" && fault.index >= start && fault.index < body.length) {
      payload = Buffer.from(payload)
      payload[fault.index - start] ^= 0xff
    }

    if (match) {
      res.writeHead(206, {
        "Content-Length": String(payload.length),
        "Content-Range": `bytes ${start}-${body.length - 1}/${body.length}`,
      })
    } else {
      res.writeHead(200, { "Content-Length": String(payload.length), "Accept-Ranges": "bytes" })
    }

    if (fault.kind === "truncate" || fault.kind === "truncateReset") {
      // Declare the full length, deliver part of it, hang up. This is a dropped
      // connection, not a short file — the exact shape a resumable downloader
      // must call a truncation rather than a completed transfer.
      //
      // The delay before tearing down is load-bearing, not a sleep-to-fix: a
      // teardown DISCARDS whatever is still buffered, so tearing down
      // immediately kills the socket before the client has even read the
      // response head. That is a transport failure (nothing was learned about
      // the artifact), not a truncation (the artifact started arriving and
      // stopped). Letting the partial body land first produces the case these
      // tests are named for.
      const reset = fault.kind === "truncateReset"
      res.write(payload.subarray(0, Math.min(fault.sent, payload.length)), () => {
        setTimeout(() => {
          const socket = res.socket
          if (reset && socket) socket.resetAndDestroy()
          else res.destroy()
        }, 100)
      })
      return
    }
    res.end(payload)
  })

  openServers.push(server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  assert.ok(address && typeof address === "object", "origin must bind a TCP port")
  const port = address.port

  return {
    url: (p: string) => `http://127.0.0.1:${port}${p}`,
    requestCount: () => requests,
    rangeStarts: () => [...rangeStarts],
    close: () => server.close(),
  }
}

type Fixture = {
  dir: string
  stagingDir: string
  destination: string
  body: Buffer
  digest: string
}

function makeFixture(tag: string, size = ARTIFACT_BYTES): Fixture {
  const dir = mkdtempSync(path.join(tmpdir(), `codevalanche-rust-downloader-${tag}-`))
  tempDirs.push(dir)
  // Random, so a copy/offset bug cannot pass on a degenerate pattern, and so the
  // digest is genuinely computed rather than a constant either side could know.
  const body = randomBytes(size)
  return {
    dir,
    stagingDir: path.join(dir, "staging"),
    destination: path.join(dir, "published", "artifact.bin"),
    body,
    // node:crypto is the independent implementation grading codevalanche-sha256.
    digest: createHash("sha256").update(body).digest("hex"),
  }
}

function stagingPath(fixture: Fixture, digest = fixture.digest): string {
  return path.join(fixture.stagingDir, `${digest}.part`)
}

function requestFrame(fixture: Fixture, url: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "download",
    protocolVersion: DOWNLOAD_PROTOCOL_VERSION,
    url,
    expectedSha256: fixture.digest,
    expectedSizeBytes: fixture.body.length,
    stagingDir: fixture.stagingDir,
    destinationPath: fixture.destination,
    ...overrides,
  })
}

type DownloaderRun = {
  exitCode: number | null
  frames: Array<Record<string, unknown>>
  terminal: Record<string, unknown>
  stdout: string
}

/**
 * Run the real binary with one request frame on stdin. Bounded: on timeout the
 * child is killed and the test fails on the null exit code. A test that hangs
 * is not a red.
 */
async function runDownloader(frame: string, env: Record<string, string> = {}): Promise<DownloaderRun> {
  const child = spawn(downloaderExe, [], {
    stdio: ["pipe", "pipe", "ignore"],
    env: { ...process.env, ...env },
  })
  child.stdin.end(`${frame}\n`)

  let stdout = ""
  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk
  })

  const exitCode = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      resolve(null)
    }, CHILD_TIMEOUT_MS)
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })

  const frames = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
  assert.ok(frames.length > 0, `downloader emitted no frames; stdout=${JSON.stringify(stdout)}`)
  return { exitCode, frames, terminal: frames[frames.length - 1]!, stdout }
}

test(
  "the Rust sha256 agrees with node:crypto over random bytes, and the artifact is published byte-exact",
  { skip: downloaderUnavailable },
  async () => {
    const fixture = makeFixture("happy")
    const origin = await startOrigin(fixture.body, { kind: "none" })
    const run = await runDownloader(requestFrame(fixture, origin.url("/artifact.bin")))

    assert.equal(run.exitCode, 0, run.stdout)
    assert.equal(run.terminal.type, "published")
    // The load-bearing assertion of this file: a digest computed by node:crypto
    // is the digest the Rust implementation reported for the same bytes.
    assert.equal(run.terminal.sha256, fixture.digest)
    assert.equal(run.terminal.bytes, fixture.body.length)
    assert.equal(run.terminal.resumed, false)
    assert.deepEqual(readFileSync(fixture.destination), fixture.body)
    assert.equal(existsSync(stagingPath(fixture)), false, "the .part file must not survive publication")
  },
)

test(
  "the real Rust protocol inspects and clears SHA-512 update staging without TypeScript filesystem authority",
  { skip: downloaderUnavailable },
  async () => {
    const fixture = makeFixture("sha512-lifecycle", 64 * 1024)
    const sha512 = createHash("sha512").update(fixture.body).digest("base64")
    const stagingKey = `sha512-${sha512.replace(/=+$/u, "").replace(/\+/gu, "-").replace(/\//gu, "_")}`
    const partial = path.join(fixture.stagingDir, `${stagingKey}.part`)
    const common = {
      protocolVersion: DOWNLOAD_PROTOCOL_VERSION,
      expectedSha512: sha512,
      expectedSizeBytes: fixture.body.length,
      stagingDir: fixture.stagingDir,
      destinationPath: fixture.destination,
    }

    const absent = await runDownloader(JSON.stringify({ type: "inspect_sha512", ...common }))
    assert.deepEqual(absent.terminal, { type: "inspected", state: "absent", bytes: 0 })

    mkdirSync(fixture.stagingDir, { recursive: true })
    writeFileSync(partial, fixture.body.subarray(0, 4096))
    const staged = await runDownloader(JSON.stringify({ type: "inspect_sha512", ...common }))
    assert.deepEqual(staged.terminal, { type: "inspected", state: "partial", bytes: 4096 })

    const cleared = await runDownloader(JSON.stringify({ type: "clear_sha512", ...common }))
    assert.deepEqual(cleared.terminal, { type: "cleared", staging: "removed" })
    assert.equal(existsSync(partial), false)
  },
)

test(
  "a truncated transfer is a typed refusal, publishes nothing, and leaves a resumable partial",
  { skip: downloaderUnavailable },
  async () => {
    const fixture = makeFixture("truncated")
    const cut = 90_000
    const origin = await startOrigin(fixture.body, { kind: "truncate", sent: cut })
    const run = await runDownloader(requestFrame(fixture, origin.url("/artifact.bin")))

    assert.equal(run.exitCode, 1, run.stdout)
    assert.equal(run.terminal.type, "refused")
    assert.equal(run.terminal.code, "truncated_transfer")
    assert.equal(run.terminal.staging, "retained")
    assert.equal(existsSync(fixture.destination), false, "a truncated transfer published something")

    const partial = readFileSync(stagingPath(fixture))
    assert.equal(partial.length, cut)
    assert.deepEqual(partial, fixture.body.subarray(0, cut))
  },
)

test(
  "a transfer RESET mid-body is a truncation too, not a mysterious transport failure",
  { skip: downloaderUnavailable },
  async () => {
    // The distinction this pins: a graceful close surfaces to the client as a
    // clean end-of-body, while a reset surfaces as a read ERROR. A downloader
    // that only recognises the first reports the more common real-world case
    // with the wrong code and loses the "resumable" signal. The first version
    // of this downloader did exactly that; this test is why it does not.
    const fixture = makeFixture("truncated-reset")
    const cut = 70_000
    const origin = await startOrigin(fixture.body, { kind: "truncateReset", sent: cut })
    const run = await runDownloader(requestFrame(fixture, origin.url("/artifact.bin")))

    assert.equal(run.exitCode, 1, run.stdout)
    assert.equal(run.terminal.code, "truncated_transfer")
    assert.equal(run.terminal.staging, "retained")
    assert.match(String(run.terminal.detail), /abortively/)
    assert.equal(existsSync(fixture.destination), false)
    assert.equal(readFileSync(stagingPath(fixture)).length, cut)
  },
)

test(
  "the truncated transfer then resumes from the partial and publishes the exact artifact",
  { skip: downloaderUnavailable },
  async () => {
    const fixture = makeFixture("resume")
    const cut = 90_000
    const broken = await startOrigin(fixture.body, { kind: "truncate", sent: cut })
    const first = await runDownloader(requestFrame(fixture, broken.url("/artifact.bin")))
    assert.equal(first.terminal.code, "truncated_transfer")
    broken.close()

    const healthy = await startOrigin(fixture.body, { kind: "none" })
    const second = await runDownloader(requestFrame(fixture, healthy.url("/artifact.bin")))

    assert.equal(second.exitCode, 0, second.stdout)
    assert.equal(second.terminal.type, "published")
    assert.equal(second.terminal.resumed, true, "the second run must resume, not restart")
    assert.equal(second.terminal.sha256, fixture.digest)
    assert.deepEqual(readFileSync(fixture.destination), fixture.body)
    // Proven from the SERVER side: the second request really carried a Range
    // header starting exactly where the first one stopped.
    assert.deepEqual(healthy.rangeStarts(), [cut])
  },
)

test(
  "a single corrupted byte is caught, quarantined, and never published",
  { skip: downloaderUnavailable },
  async () => {
    const fixture = makeFixture("corrupt")
    // Status, Content-Length and byte count are all impeccable. Only the content
    // is wrong: nothing but the digest can catch this.
    const origin = await startOrigin(fixture.body, { kind: "corrupt", index: ARTIFACT_BYTES - 1 })
    const run = await runDownloader(requestFrame(fixture, origin.url("/artifact.bin")))

    assert.equal(run.exitCode, 1, run.stdout)
    assert.equal(run.terminal.type, "refused")
    assert.equal(run.terminal.code, "digest_mismatch")
    assert.equal(run.terminal.staging, "quarantined")
    assert.equal(existsSync(fixture.destination), false, "corrupt bytes became observable")
    assert.equal(existsSync(stagingPath(fixture)), false, "the poisoned .part was not moved aside")
    assert.match(String(run.terminal.detail), new RegExp(fixture.digest))
  },
)

test(
  "a resume over a tampered prefix is still caught by the final digest",
  { skip: downloaderUnavailable },
  async () => {
    const fixture = makeFixture("tampered-prefix")
    const prefixLength = 120_000
    const tamperedIndex = 77

    // The .part file was edited between runs. The tail that arrives is perfectly
    // honest — a downloader that hashed only the newly downloaded bytes, or that
    // persisted hasher state across runs, would publish this corrupt artifact.
    mkdirSync(fixture.stagingDir, { recursive: true })
    const prefix = Buffer.from(fixture.body.subarray(0, prefixLength))
    prefix[tamperedIndex] ^= 0xff
    writeFileSync(stagingPath(fixture), prefix)

    const origin = await startOrigin(fixture.body, { kind: "none" })
    const run = await runDownloader(requestFrame(fixture, origin.url("/artifact.bin")))

    assert.equal(run.exitCode, 1, run.stdout)
    assert.equal(run.terminal.code, "digest_mismatch")
    assert.equal(run.terminal.staging, "quarantined")
    assert.equal(existsSync(fixture.destination), false)
    // The resume genuinely happened — otherwise this test would prove nothing
    // about resumed prefixes.
    assert.deepEqual(origin.rangeStarts(), [prefixLength])
  },
)

test(
  "a publication interrupted after verification leaves nothing at the destination, and recovers",
  { skip: downloaderUnavailable },
  async () => {
    const fixture = makeFixture("interrupted")
    const origin = await startOrigin(fixture.body, { kind: "none" })
    const frame = requestFrame(fixture, origin.url("/artifact.bin"))

    const crashed = await runDownloader(frame, {
      CODEVALANCHE_DOWNLOADER_TEST_CRASH_BEFORE_PUBLISH: "1",
    })
    assert.notEqual(crashed.exitCode, 0, "an aborted publication reported success")
    assert.equal(
      crashed.frames.some((f) => f.type === "published"),
      false,
      `no published frame may be emitted: ${crashed.stdout}`,
    )
    assert.equal(existsSync(fixture.destination), false, "a half-published artifact is observable")

    // The verified bytes are staged, so recovery is a rename and not a refetch.
    const staged = readFileSync(stagingPath(fixture))
    assert.equal(createHash("sha256").update(staged).digest("hex"), fixture.digest)

    const recovered = await runDownloader(frame)
    assert.equal(recovered.exitCode, 0, recovered.stdout)
    assert.equal(recovered.terminal.type, "published")
    assert.deepEqual(readFileSync(fixture.destination), fixture.body)
  },
)

test(
  "an expected digest that is off by one hex character is refused (negative control on the grader itself)",
  { skip: downloaderUnavailable },
  async () => {
    const fixture = makeFixture("wrong-digest")
    const origin = await startOrigin(fixture.body, { kind: "none" })
    // Flip the last hex digit of the CORRECT digest. The bytes are perfect; only
    // the expectation is wrong. If this passed, every digest assertion in this
    // file would be decorative.
    const last = fixture.digest.slice(-1)
    const wrong = fixture.digest.slice(0, -1) + (last === "0" ? "1" : "0")
    const run = await runDownloader(requestFrame(fixture, origin.url("/artifact.bin"), { expectedSha256: wrong }))

    assert.equal(run.exitCode, 1, run.stdout)
    assert.equal(run.terminal.code, "digest_mismatch")
    assert.equal(existsSync(fixture.destination), false)
  },
)

test(
  "a protocol version this host does not speak is a typed FATAL that touches nothing",
  { skip: downloaderUnavailable },
  async () => {
    const fixture = makeFixture("bad-version")
    const origin = await startOrigin(fixture.body, { kind: "none" })
    const run = await runDownloader(
      requestFrame(fixture, origin.url("/artifact.bin"), {
        protocolVersion: DOWNLOAD_PROTOCOL_VERSION + 1,
      }),
    )

    assert.equal(run.exitCode, 2, run.stdout)
    assert.equal(run.terminal.type, "fatal")
    assert.equal(run.terminal.code, "protocol_version_unsupported")
    assert.equal(origin.requestCount(), 0, "a version fatal must precede any transport")
    assert.equal(existsSync(fixture.stagingDir), false, "a fatal must touch nothing on disk")
  },
)

test(
  "a request carrying no digest is a typed FATAL — there is no digest-free download",
  { skip: downloaderUnavailable },
  async () => {
    const fixture = makeFixture("no-digest")
    const origin = await startOrigin(fixture.body, { kind: "none" })

    const empty = await runDownloader(requestFrame(fixture, origin.url("/a.bin"), { expectedSha256: "" }))
    assert.equal(empty.exitCode, 2, empty.stdout)
    assert.equal(empty.terminal.code, "digest_missing")

    // The field cannot even be omitted: the frame fails to parse against the
    // contract, which is a fatal rather than a permissive default.
    const omitted = JSON.stringify({
      type: "download",
      protocolVersion: DOWNLOAD_PROTOCOL_VERSION,
      url: origin.url("/a.bin"),
      expectedSizeBytes: fixture.body.length,
      stagingDir: fixture.stagingDir,
      destinationPath: fixture.destination,
    })
    const missing = await runDownloader(omitted)
    assert.equal(missing.exitCode, 2, missing.stdout)
    assert.equal(missing.terminal.type, "fatal")
    assert.equal(missing.terminal.code, "request_malformed")

    assert.equal(origin.requestCount(), 0, "no digest means no transport at all")
    assert.equal(existsSync(fixture.destination), false)
  },
)

test(
  "an https url is a typed FATAL, never a silent downgrade to cleartext",
  { skip: downloaderUnavailable },
  async () => {
    const fixture = makeFixture("https")
    const run = await runDownloader(requestFrame(fixture, "https://example.invalid/artifact.bin"))
    assert.equal(run.exitCode, 2, run.stdout)
    assert.equal(run.terminal.code, "scheme_unsupported")
    assert.equal(existsSync(fixture.stagingDir), false)
  },
)

test(
  "an already published artifact is never overwritten",
  { skip: downloaderUnavailable },
  async () => {
    const fixture = makeFixture("occupied")
    mkdirSync(path.dirname(fixture.destination), { recursive: true })
    const incumbent = Buffer.from("an artifact somebody else published")
    writeFileSync(fixture.destination, incumbent)

    const origin = await startOrigin(fixture.body, { kind: "none" })
    const run = await runDownloader(requestFrame(fixture, origin.url("/artifact.bin")))

    assert.equal(run.exitCode, 1, run.stdout)
    assert.equal(run.terminal.code, "destination_occupied")
    assert.deepEqual(readFileSync(fixture.destination), incumbent)
    assert.equal(origin.requestCount(), 0, "the refusal must precede any transport")
  },
)

test(
  "the shipped TypeScript catalog still declares a digest for every downloadable model",
  { skip: false },
  async () => {
    // Not a Rust test: the contrast this lane is reporting. The Rust contract
    // makes a digest structurally mandatory; the TypeScript store treats it as
    // optional at runtime (`model.gguf.sha256 ? createHash(...) : null`) and
    // relies on the catalog always carrying one. That reliance is checked HERE
    // and in tests/codevalanche-desktop-local-ai-catalog-download-metadata-schema —
    // never in the download path itself.
    const { assertCodevalancheDesktopLocalAiCatalogSchema } = await import(
      "../lib/desktop/codevalancheDesktopLocalAiCatalog.ts"
    )
    assert.doesNotThrow(() => assertCodevalancheDesktopLocalAiCatalogSchema())
  },
)
