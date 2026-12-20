// M-GH::GR-18 / GR-10 (WP-OPS): the operations page keeps one registry row per
// signing authority and one credential-source row per operation. The rows are
// bound to the source tree so they cannot drift: every committed public key is
// listed with its real SPKI fingerprint, no stale fingerprint survives, and the
// signer inputs/secret names the rows cite exist where they are claimed to.
import assert from "node:assert/strict"
import { createHash, createPublicKey } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = fileURLToPath(new URL("../..", import.meta.url))
const read = (relativePath) => readFileSync(path.join(repoRoot, relativePath), "utf8")

const DOC = "docs/operations/github-migration-and-capacity.md"
const TRUSTED_KEYS = "desktop/runtime-packs/codevalanche-harness-manifest-trusted-keys.json"
const RUNTIME_PACK_PEM = "desktop/runtime-packs/codevalanche-pack-signing-public.pem"

const spkiSha256 = (pem) => createHash("sha256")
  .update(createPublicKey(pem).export({ type: "spki", format: "der" }))
  .digest("hex")

function section(markdown, heading) {
  const start = markdown.indexOf(heading)
  assert.notEqual(start, -1, `${heading} exists`)
  const rest = markdown.slice(start + heading.length)
  const next = rest.search(/^##? /mu)
  return next === -1 ? rest : rest.slice(0, next)
}

function rowContaining(sectionText, needle) {
  const row = sectionText.split(/\r?\n/u).find((line) => line.startsWith("|") && line.includes(needle))
  assert.ok(row, `registry row for ${needle}`)
  return row
}

test("every harness manifest trusted key has a registry row with its real fingerprint", () => {
  const registry = section(read(DOC), "## Signing authority registry")
  const { keys } = JSON.parse(read(TRUSTED_KEYS))
  assert.ok(keys.length >= 2)
  for (const key of keys) {
    const row = rowContaining(registry, `\`${key.id}\``)
    assert.ok(row.includes(`\`${spkiSha256(key.publicKeyPem)}\``), `${key.id} fingerprint matches ${TRUSTED_KEYS}`)
    assert.ok(row.includes(key.role), `${key.id} row names its ${key.role} role`)
  }
})

test("the runtime-pack authority row carries the pinned PEM fingerprint and stays separate", () => {
  const registry = section(read(DOC), "## Signing authority registry")
  const row = rowContaining(registry, `\`${RUNTIME_PACK_PEM}\``)
  assert.ok(row.includes(`\`${spkiSha256(read(RUNTIME_PACK_PEM))}\``))
  assert.match(row, /does not inherit the harness multi-key procedure/u)
})

test("the registry lists no fingerprint that is not a committed key", () => {
  const registry = section(read(DOC), "## Signing authority registry")
  const committed = new Set([
    ...JSON.parse(read(TRUSTED_KEYS)).keys.map((key) => spkiSha256(key.publicKeyPem)),
    spkiSha256(read(RUNTIME_PACK_PEM)),
  ])
  const listed = [...registry.matchAll(/`([a-f0-9]{64})`/gu)].map((match) => match[1])
  assert.equal(listed.length, committed.size)
  for (const fingerprint of listed) assert.ok(committed.has(fingerprint), `${fingerprint} is a committed key`)
})

test("local signer inputs stay outside CI and public verification references resolve", () => {
  const doc = read(DOC)
  assert.match(read("scripts/harness-manifest/sign.mjs"), /process\.env\.CODEVALANCHE_HARNESS_MANIFEST_SIGNING_PRIVATE_KEY/u)
  assert.match(read("scripts/generate-codevalanche-runtime-pack-signature.mjs"), /process\.env\.CODEVALANCHE_PACK_SIGNING_PRIVATE_KEY/u)
  for (const name of ["harness-manifest-robot.yml", "release-signed.yml"]) {
    assert.equal(existsSync(path.join(repoRoot, ".github/workflows", name)), false)
  }
  assert.doesNotMatch(doc, /backup unknown|UNVERIFIED|\.pem\s*[:=]\s*['"]|BEGIN PRIVATE KEY/u)
  assert.match(read("scripts/release/windows-authenticode-policy.mjs"), /publicKeySha256/u)
  const reader = read("desktop/native/rust/codevalanche-ai-connections/src/qualification/manifest.rs")
  assert.match(reader, /fn keys_from_document/u)
  assert.match(reader, /keys_from_document\(KEYS\.as_bytes\(\)\)/u)
  assert.match(reader, /include_str!\("[^"]*codevalanche-harness-manifest-trusted-keys\.json"\)/u)
  const cited = [...doc.matchAll(/`((?:desktop|lib|scripts|tests|\.github)\/[A-Za-z0-9._/-]+)`/gu)].map((match) => match[1])
  for (const relativePath of cited) assert.ok(existsSync(path.join(repoRoot, relativePath)), `${relativePath} exists`)
})

test("credential matrix keeps unproven principals unverified and names the publisher boundary", () => {
  const matrix = section(read(DOC), "### Credential source matrix")
  const publisherRow = rowContaining(matrix, "scripts/publish-codevalanche-desktop-public-release.mjs")
  assert.match(publisherRow, /`GH_TOKEN` is cleared/u)
  assert.match(read("scripts/publish-codevalanche-desktop-public-release.mjs"), /env: \{ \.\.\.process\.env, GH_TOKEN: "" \}/u)
  const rows = matrix.split(/\r?\n/u).filter((line) => /^\| (?!Operation|---)/u.test(line))
  assert.ok(rows.length >= 6)
  for (const row of rows) {
    const proof = row.split("|").at(-2).trim()
    assert.ok(proof === "none recorded" || proof === "per executed run", `no access proof is claimed without a dated probe: ${row}`)
  }
})
