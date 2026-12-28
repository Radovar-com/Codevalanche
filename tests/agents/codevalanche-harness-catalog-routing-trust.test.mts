// WP-HARNESSCAT: M-GH::GR-16 (the harness catalog is its own channel and the
// post-publication helper is honest about its local effects) and M-GH::GR-17
// (monotonic revision + persistent trust: an installed profile with a
// high-water and a new profile accept the same published pair, downgrade and
// same-revision conflict stay refused, and the signature is checked over the
// real protocol message including the domain prefix).
//
// Synthetic keys and an in-process fetch only: nothing is downloaded and no
// real catalog, signing key or release is touched.
import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { test } from "node:test"
import { CODEVALANCHE_HARNESS_MANIFEST_DOMAIN, CODEVALANCHE_HARNESS_MANIFEST_URL } from "../../lib/desktop/codevalancheDesktopHarnessManifest.ts"
import { createCodevalancheHarnessManifestStore } from "../../tools/runtime-packs/codevalancheDesktopHarnessManifestStore.ts"

const pins = JSON.parse(fs.readFileSync(new URL("../../desktop/native/rust/codevalanche-cli-update/qualified-cli-pins.json", import.meta.url), "utf8"))
const key = crypto.generateKeyPairSync("ed25519"), pem = key.publicKey.export({ type: "spki", format: "pem" }).toString()
const scratch = path.join(os.tmpdir(), `codevalanche-harness-catalog-trust-${crypto.randomUUID()}`)
fs.mkdirSync(scratch, { recursive: true })
const now = Date.parse("2026-10-09T00:00:00Z")

type Published = { bytes: string; signature: string }
const manifestBytes = (revision: number, generatedAt = "2026-10-08T00:00:00Z") => JSON.stringify({ schema: "codevalanche.harness-manifest@1", revision, generatedAt, expiresAt: "2026-10-10T00:00:00Z", channel: "recommended", npmPins: pins }) + "\n"
const sign = (bytes: string, withDomain = true) => crypto.sign(null, Buffer.from((withDomain ? CODEVALANCHE_HARNESS_MANIFEST_DOMAIN : "") + bytes.replace(/\r\n/gu, "\n")), key.privateKey).toString("base64")
const pair = (revision: number, generatedAt?: string): Published => { const bytes = manifestBytes(revision, generatedAt); return { bytes, signature: sign(bytes) } }

function profile(name: string, feed: { current: Published }) {
  const root = path.join(scratch, `${name}-${crypto.randomUUID()}`); fs.mkdirSync(root)
  const urls: string[] = []
  const fetchImpl = async (url: string) => { urls.push(url); return new Response(url.endsWith(".sig") ? feed.current.signature : feed.current.bytes) }
  const store = createCodevalancheHarnessManifestStore({ stateRoot: root, appVersion: "0.2.8900", now: () => now }, { publicKeyPem: pem, fetchImpl })
  return { root, store, urls }
}

test("GR-17: a profile with an existing high-water and a new profile accept the same published pair", async () => {
  const feed = { current: pair(1) }
  const installed = profile("installed", feed)
  assert.equal((await installed.store.refresh({ fresh: true })).manifest?.revision, 1)
  feed.current = pair(2)
  const fresh = profile("fresh", feed)
  const advanced = await installed.store.refresh({ fresh: true }), first = await fresh.store.refresh({ fresh: true })
  assert.equal(advanced.status, "accepted"); assert.equal(advanced.canActivate, true); assert.equal(advanced.manifest?.revision, 2)
  assert.equal(first.status, "accepted"); assert.equal(first.canActivate, true); assert.equal(first.manifest?.revision, 2)
  // Both profiles persisted the exact same signed pair as their high-water.
  const highWater = (root: string) => JSON.parse(fs.readFileSync(path.join(root, "harness-manifest", "high-water.json"), "utf8"))
  assert.deepEqual(highWater(installed.root), highWater(fresh.root))
  assert.equal(highWater(fresh.root).bytes, feed.current.bytes)
  // The catalog is read from its own channel (JSON + .sig), not the EXE feed.
  assert.deepEqual([...new Set(fresh.urls)].sort(), [CODEVALANCHE_HARNESS_MANIFEST_URL, `${CODEVALANCHE_HARNESS_MANIFEST_URL}.sig`].sort())
})

test("GR-17: the same pair re-served with CRLF line endings is the same revision, not a conflict", async () => {
  const feed = { current: pair(3) }
  const installed = profile("crlf", feed)
  assert.equal((await installed.store.refresh({ fresh: true })).manifest?.revision, 3)
  feed.current = { bytes: feed.current.bytes.replace(/\n/gu, "\r\n"), signature: feed.current.signature }
  const again = await installed.store.refresh({ fresh: true })
  assert.equal(again.canActivate, true); assert.equal(again.errorCode ?? null, null); assert.equal(again.manifest?.revision, 3)
})

test("GR-17: downgrade and same-revision different bytes stay refused for every profile that holds a high-water", async () => {
  const feed = { current: pair(5) }
  const installed = profile("installed-refusal", feed), fresh = profile("fresh-refusal", feed)
  await installed.store.refresh({ fresh: true }); await fresh.store.refresh({ fresh: true })
  for (const client of [installed, fresh]) {
    feed.current = pair(4)
    const rollback = await client.store.refresh({ fresh: true })
    assert.equal(rollback.errorCode, "harness_manifest_revision_rollback"); assert.equal(rollback.manifest?.revision, 5)
    feed.current = pair(5, "2026-10-08T01:00:00Z")
    const conflict = await client.store.refresh({ fresh: true })
    assert.equal(conflict.errorCode, "harness_manifest_revision_conflict"); assert.equal(conflict.manifest?.revision, 5)
    feed.current = pair(5)
  }
})

test("GR-17: a signature over the bare bytes (no domain prefix) is refused", async () => {
  const bytes = manifestBytes(1)
  const bare = profile("bare", { current: { bytes, signature: sign(bytes, false) } })
  const state = await bare.store.refresh({ fresh: true })
  assert.equal(state.canActivate, false); assert.equal(state.errorCode, "harness_manifest_signature_invalid")
  assert.equal(fs.existsSync(path.join(bare.root, "harness-manifest", "high-water.json")), false)
})

test("GR-16: verify.mjs --url states it writes local probe state and names the directory it wrote", () => {
  const usage = spawnSync(process.execPath, ["scripts/harness-manifest/verify.mjs", "--url", "--unexpected"], { cwd: process.cwd(), encoding: "utf8", windowsHide: true, timeout: 30000 })
  assert.notEqual(usage.status, 0)
  assert.match(usage.stderr, /writes local probe state under C:\/cvw\/harness-update-scratch\/verify-url-<uuid>; not a side-effect-free GET/u)
  const source = fs.readFileSync("scripts/harness-manifest/verify.mjs", "utf8")
  const output = source.split(/\r?\n/u).find(line => line.includes("applicationLatest:release.tag_name")) ?? ""
  assert.match(output, /localStateRoot:probeRoot/u)
})
