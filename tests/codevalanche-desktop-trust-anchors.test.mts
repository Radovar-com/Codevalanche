import assert from "node:assert/strict"
import crypto from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import { parseCodevalancheHarnessManifestTrustedKeys } from "../lib/desktop/codevalancheDesktopHarnessManifest.ts"
import { createCodevalancheHarnessManifestStore } from "../tools/runtime-packs/codevalancheDesktopHarnessManifestStore.ts"
import {
  CODEVALANCHE_COMPILED_HARNESS_MANIFEST_TRUSTED_KEYS,
  CODEVALANCHE_COMPILED_RUNTIME_PACK_SIGNING_PUBLIC_KEY_PEM,
  narrowCodevalancheHarnessManifestTrustedKeyPems,
  narrowCodevalancheRuntimePackSigningKeyPem,
} from "../lib/desktop/codevalancheDesktopTrustAnchors.ts"

// CV-020 (security audit, 17 Oct 2026): the harness-manifest / model-catalog /
// runtime-pack Ed25519 trust anchors are compiled in. The shipped resource files
// can only NARROW them: a key the file names that is not compiled verifies nothing.

const repo = path.resolve(import.meta.dirname, "..")
const packs = path.join(repo, "desktop", "runtime-packs")
const pem = (key: crypto.KeyObject) => key.export({ type: "spki", format: "pem" }).toString()

test("cv020: the compiled anchors are exactly the committed key files", () => {
  const committed = parseCodevalancheHarnessManifestTrustedKeys(
    readFileSync(path.join(packs, "codevalanche-harness-manifest-trusted-keys.json"), "utf8"),
  )
  assert.deepEqual(
    CODEVALANCHE_COMPILED_HARNESS_MANIFEST_TRUSTED_KEYS.map((key) => ({ ...key })),
    committed,
    "rotating a harness key means changing the compiled constant AND the file together",
  )
  assert.equal(
    CODEVALANCHE_COMPILED_RUNTIME_PACK_SIGNING_PUBLIC_KEY_PEM,
    readFileSync(path.join(packs, "codevalanche-pack-signing-public.pem"), "utf8").replace(/\r\n/gu, "\n"),
  )
})

test("cv020: a key file can narrow the compiled set but never add to it", () => {
  const [owner, robot] = CODEVALANCHE_COMPILED_HARNESS_MANIFEST_TRUSTED_KEYS.map((key) => key.publicKeyPem)
  const foreign = pem(crypto.generateKeyPairSync("ed25519").publicKey)
  assert.deepEqual(narrowCodevalancheHarnessManifestTrustedKeyPems([owner!, robot!]), [owner, robot])
  assert.deepEqual(narrowCodevalancheHarnessManifestTrustedKeyPems([robot!]), [robot], "dropping a key narrows")
  assert.deepEqual(narrowCodevalancheHarnessManifestTrustedKeyPems([owner!, foreign]), [owner], "a foreign key is ignored")
  assert.deepEqual(narrowCodevalancheHarnessManifestTrustedKeyPems([foreign]), [], "a file of foreign keys trusts nothing")
  // The same key in CRLF PEM text is the same key.
  assert.deepEqual(narrowCodevalancheHarnessManifestTrustedKeyPems([owner!.replace(/\n/gu, "\r\n")]).length, 1)

  assert.equal(narrowCodevalancheRuntimePackSigningKeyPem(CODEVALANCHE_COMPILED_RUNTIME_PACK_SIGNING_PUBLIC_KEY_PEM.replace(/\n/gu, "\r\n")),
    CODEVALANCHE_COMPILED_RUNTIME_PACK_SIGNING_PUBLIC_KEY_PEM)
  assert.equal(narrowCodevalancheRuntimePackSigningKeyPem(foreign), null, "a replaced pack key verifies nothing")
  assert.equal(narrowCodevalancheRuntimePackSigningKeyPem("not a key"), null)
})

function withPlantedResources(run: (paths: { root: string; resources: string; state: string; key: crypto.KeyPairKeyObjectResult }) => void) {
  const root = mkdtempSync(path.join(tmpdir(), "cv020-"))
  try {
    const resources = path.join(root, "resources"), state = path.join(root, "state")
    mkdirSync(path.join(resources, "runtime-packs"), { recursive: true })
    const key = crypto.generateKeyPairSync("ed25519")
    writeFileSync(path.join(resources, "runtime-packs", "codevalanche-harness-manifest-trusted-keys.json"), JSON.stringify({
      schema: "codevalanche.harness-manifest.trusted-keys@1",
      keys: [{ id: "planted-owner", role: "owner", publicKeyPem: pem(key.publicKey) }],
    }))
    run({ root, resources, state, key })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test("cv020: a manifest signed by a key only a replaced resources file names is refused", () => {
  withPlantedResources(({ resources, state, key }) => {
    const floor = JSON.parse(readFileSync(path.join(repo, "desktop/native/rust/codevalanche-cli-update/qualified-cli-pins.json"), "utf8"))
    const bytes = `${JSON.stringify({ schema: "codevalanche.harness-manifest@1", revision: 9, generatedAt: "2026-10-01T00:00:00Z",
      expiresAt: "2099-01-01T00:00:00Z", channel: "recommended", npmPins: floor })}\n`
    const signature = crypto.sign(null, Buffer.from(`codevalanche.harness-manifest@1\n${bytes}`), key.privateKey).toString("base64")
    const store = path.join(state, "harness-manifest")
    mkdirSync(store, { recursive: true })
    writeFileSync(path.join(store, "high-water.json"), JSON.stringify({ schema: "codevalanche.harness-manifest.high-water@1", bytes, signature }))
    writeFileSync(path.join(store, "accepted.json"), bytes)
    writeFileSync(path.join(store, "accepted.sig"), `${signature}\n`)
    const read = createCodevalancheHarnessManifestStore({ stateRoot: state, appVersion: "0.2.9000", resourcesPath: resources }).read()
    assert.notEqual(read.status, "accepted")
    assert.notEqual(read.status, "expired")
    assert.equal(read.canActivate, false)
  })
})

test("cv020: every runtime reader of the key files narrows, and no product code overrides the anchors", () => {
  const readers: Record<string, string[]> = {
    "tools/runtime-packs/codevalancheDesktopHarnessManifestStore.ts": ["narrowCodevalancheHarnessManifestTrustedKeyPems("],
    "lib/ai/runtimePackActivation.ts": ["narrowCodevalancheHarnessManifestTrustedKeyPems("],
    "lib/ai/runtimePackRegistry.ts": ["narrowCodevalancheHarnessManifestTrustedKeyPems(", "narrowCodevalancheRuntimePackSigningKeyPem("],
  }
  for (const [file, calls] of Object.entries(readers)) {
    const source = readFileSync(path.join(repo, file), "utf8")
    for (const call of calls) assert.ok(source.includes(call), `${file} calls ${call}`)
    // A file that opens the pack-signing key file narrows it too.
    if (source.includes("codevalanche-pack-signing-public.pem")) assert.ok(source.includes("narrowCodevalancheRuntimePackSigningKeyPem("), `${file} narrows the pack-signing key`)
    // Each parse of the trusted-keys file is wrapped by the narrowing.
    const parses = source.split("parseCodevalancheHarnessManifestTrustedKeys(").length - 1
    const narrowed = source.split("narrowCodevalancheHarnessManifestTrustedKeyPems(parseCodevalancheHarnessManifestTrustedKeys(").length - 1
    assert.equal(parses, narrowed, `${file}: a trusted-keys parse escapes the narrowing`)
  }
  const offenders: string[] = []
  const walk = (directory: string) => {
    for (const entry of readdirSync(path.join(repo, directory), { withFileTypes: true })) {
      const relative = path.posix.join(directory, entry.name)
      if (entry.isDirectory()) { if (entry.name !== "node_modules") walk(relative); continue }
      if (!/\.(?:ts|tsx|mts|mjs|cjs|js)$/u.test(entry.name) || relative === "lib/desktop/codevalancheDesktopTrustAnchors.ts") continue
      if (readFileSync(path.join(repo, relative), "utf8").includes("overrideCodevalancheTrustAnchorsForTests")) offenders.push(relative)
    }
  }
  for (const directory of ["lib", "app", "desktop/bridge"]) walk(directory)
  assert.deepEqual(offenders, [], "only tests may name their own trust anchors")
})

test("the local robot signs the harness only, even when the file lists its key first", async () => {
  const { catalogVerificationKeys } = await import("../scripts/harness-manifest/model-catalog.mjs")
  const keys = CODEVALANCHE_COMPILED_HARNESS_MANIFEST_TRUSTED_KEYS
  const local = keys.find(key => key.id === "robot-local-20261212")!.publicKeyPem
  const existing = keys.filter(key => key.id === "owner-20261009" || key.id === "robot-20261010").map(key => key.publicKeyPem)
  assert.equal(existing.length, 2)
  assert.deepEqual(narrowCodevalancheHarnessManifestTrustedKeyPems([local]), [local])
  assert.deepEqual(catalogVerificationKeys([local, ...existing]), existing)
  assert.deepEqual(catalogVerificationKeys([local]), [])
})
