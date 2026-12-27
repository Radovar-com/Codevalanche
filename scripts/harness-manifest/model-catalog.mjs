// W7-MODELS: builds, signs and verifies the signed model catalog
// (lib/ai/codevalancheRemoteModelCatalog.ts) that installed apps read beside the
// harness manifest. Revision 1 is this build's own built-in lists; a later
// revision adds or corrects models (`--additions`), so a new model reaches
// installed apps without a new EXE.
//
//   node --experimental-strip-types scripts/harness-manifest/model-catalog.mjs build --revision N --generated-at <ISO Z> --out <file> [--additions <json>] [--previous <json>]
//   node --experimental-strip-types scripts/harness-manifest/model-catalog.mjs sign <catalog.json> <catalog.json.sig>
//   node --experimental-strip-types scripts/harness-manifest/model-catalog.mjs verify <catalog.json> <catalog.json.sig> [--public-key <pem>]
//   node --experimental-strip-types scripts/harness-manifest/model-catalog.mjs verify --schema-only <catalog.json>
//
// `sign` reads the same CODEVALANCHE_HARNESS_MANIFEST_SIGNING_PRIVATE_KEY as
// sign.mjs and never prints it. Publishing (upload of the pair to the rolling
// `harness-manifest` release, Radovar-com first, then the legacy bridge) is the
// operator's / robot's step; this script makes no network call.
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import {
  CODEVALANCHE_REMOTE_MODEL_CATALOG_DOMAIN,
  CODEVALANCHE_REMOTE_MODEL_CATALOG_MAX_BYTES,
  CODEVALANCHE_REMOTE_MODEL_CATALOG_SCHEMA,
  normalizeCodevalancheRemoteModelCatalogBytes,
  parseCodevalancheRemoteModelCatalog,
} from "../../lib/ai/codevalancheRemoteModelCatalog.ts"
import { classifyCodevalancheModelSelection, isSameCodevalancheModelSelection } from "../../lib/ai/codevalancheProviderContracts.ts"
import { buildDesktopProviderGroups } from "../../lib/desktop/codevalancheDesktopModelPickerBridge.ts"
import { getCodevalancheDesktopClaudeCliModelCapability } from "../../lib/desktop/codevalancheDesktopClaudeCliModels.ts"
import { getCodevalancheDesktopCodexModelCapability } from "../../lib/desktop/codevalancheDesktopCodexModelContract.ts"
import {
  CODEVALANCHE_HARNESS_MANIFEST_TRUSTED_KEYS_FILE,
  parseCodevalancheHarnessManifestTrustedKeys,
  verifyCodevalancheHarnessSignedDocumentWithTrustedKeys,
} from "../../lib/desktop/codevalancheDesktopHarnessManifest.ts"

import {
  CODEVALANCHE_COMPILED_HARNESS_MANIFEST_TRUSTED_KEYS,
  narrowCodevalancheHarnessManifestTrustedKeyPems,
} from "../../lib/desktop/codevalancheDesktopTrustAnchors.ts"

export function catalogVerificationKeys(resources) {
  const anchors = CODEVALANCHE_COMPILED_HARNESS_MANIFEST_TRUSTED_KEYS
    .filter(key => key.id === "owner-20261009" || key.id === "robot-20261010")
    .map(key => key.publicKeyPem)
  return narrowCodevalancheHarnessManifestTrustedKeyPems(resources, anchors)
}

const repo = fileURLToPath(new URL("../..", import.meta.url))
/** The one list of model windows: the native engine reads the same file. */
const SHIPPED_MODELS = JSON.parse(fs.readFileSync(path.join(repo, "desktop/native/rust/codevalanche-ai-connections/src/models/shipped-catalog.json"), "utf8")).models

/** The longest answer a vendor publishes, for the models whose vendor publishes one. */
const MAX_OUTPUT_TOKENS = [
  ["claude:claude-opus-5-6", 128_000],
  ["claude:claude-opus-5-5", 128_000],
  ["claude:claude-sonnet-5-6", 128_000],
  ["claude:claude-sonnet-5-5", 128_000],
  ["claude:claude-haiku-5-5", 128_000],
  ["claude:claude-sonnet-5", 64_000],
  ["zai:glm-5-turbo", 131_072],
  ["zai-plan:glm-5.2", 64_000],
  ["zai-plan:glm-5-turbo", 64_000],
]

/**
 * Every concrete model of this build's remote picker groups, with the window
 * and the reasoning levels the built-in tables give it. Read with no catalog
 * installed, so this is exactly the offline fallback of the build that runs it.
 */
export function listCodevalancheBuiltinModelCatalogEntries() {
  const entries = []
  for (const group of buildDesktopProviderGroups()) {
    if (group.isLocalOfflineCapable) continue
    for (const model of group.models) {
      if (model.isStaticPlaceholder || classifyCodevalancheModelSelection(model.id).kind !== "qualified") continue
      const entry = { id: model.id, provider: group.providerId, label: model.label }
      const window = SHIPPED_MODELS.find((row) => isSameCodevalancheModelSelection(row.id, model.id))?.declaredWindowTokens
      if (window !== undefined) entry.contextWindowTokens = window
      const maxOutputTokens = MAX_OUTPUT_TOKENS.find(([id]) => isSameCodevalancheModelSelection(id, model.id))?.[1]
      if (maxOutputTokens !== undefined) entry.maxOutputTokens = maxOutputTokens
      const capability = group.providerId === "codex" ? getCodevalancheDesktopCodexModelCapability(model.id)
        : group.providerId === "anthropic-cli" ? getCodevalancheDesktopClaudeCliModelCapability(model.id, { staticOnly: true }) : null
      if (capability) {
        entry.reasoningEfforts = [...capability.supportedReasoningEfforts]
        entry.defaultReasoningEffort = capability.defaultReasoningEffort ?? null
      }
      entries.push(entry)
    }
  }
  return entries
}

/**
 * The catalog document: the previous revision's models (or the built-ins),
 * then `additions` laid over them by id (a new id is appended). Throws when the
 * result is not a catalog this build reads in full.
 */
export function buildCodevalancheModelCatalogDocument({ revision, generatedAt, additions = [], previous = null }) {
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("model_catalog_revision_invalid")
  const base = previous ? parseOrThrow(previous).models.map((entry) => ({ ...entry })) : listCodevalancheBuiltinModelCatalogEntries()
  if (previous && parseOrThrow(previous).revision >= revision) throw new Error("model_catalog_revision_not_increasing")
  if (!Array.isArray(additions)) throw new Error("model_catalog_additions_invalid")
  const models = [...base]
  for (const addition of additions) {
    const index = models.findIndex((entry) => isSameCodevalancheModelSelection(entry.id, addition?.id))
    if (index >= 0) models[index] = { ...addition }
    else models.push({ ...addition })
  }
  const bytes = `${JSON.stringify({ schema: CODEVALANCHE_REMOTE_MODEL_CATALOG_SCHEMA, revision, generatedAt, models }, null, 2)}\n`
  const parsed = parseOrThrow(bytes)
  if (parsed.models.length !== models.length) throw new Error("model_catalog_entry_invalid")
  return bytes
}

function parseOrThrow(bytes) {
  const result = parseCodevalancheRemoteModelCatalog(bytes)
  if (!result.ok) throw new Error(result.code)
  return result.catalog
}

export function signCodevalancheModelCatalog(bytes, privateKey) {
  const parsed = parseCodevalancheRemoteModelCatalog(bytes)
  if (!parsed.ok) throw new Error(parsed.code)
  if (parsed.skipped !== 0) throw new Error("model_catalog_entry_invalid")
  return crypto.sign(null, Buffer.from(CODEVALANCHE_REMOTE_MODEL_CATALOG_DOMAIN + normalizeCodevalancheRemoteModelCatalogBytes(bytes)), privateKey).toString("base64")
}

export function verifyCodevalancheModelCatalog(bytes, signature, trustedKeyPems) {
  return verifyCodevalancheHarnessSignedDocumentWithTrustedKeys(CODEVALANCHE_REMOTE_MODEL_CATALOG_DOMAIN, CODEVALANCHE_REMOTE_MODEL_CATALOG_MAX_BYTES, bytes, signature, trustedKeyPems)
}

function readSigningKey(value) {
  if (value.includes("-----BEGIN")) return value
  const body = value.replace(/\s+/gu, "")
  if (body.length >= 60 && /^[A-Za-z0-9+/]+={0,2}$/u.test(body)) return { key: Buffer.from(body, "base64"), format: "der", type: "pkcs8" }
  if (fs.existsSync(value)) return fs.readFileSync(value, "utf8")
  throw new Error("model_catalog_signing_key_unreadable")
}

function main(args) {
  const [command, ...rest] = args
  if (command === "build") {
    const options = {}
    for (let index = 0; index < rest.length; index += 2) {
      if (!["--revision", "--generated-at", "--out", "--additions", "--previous"].includes(rest[index]) || !rest[index + 1] || Object.hasOwn(options, rest[index])) throw new Error("model_catalog_build_arguments_invalid")
      options[rest[index]] = rest[index + 1]
    }
    for (const required of ["--revision", "--generated-at", "--out"]) if (!options[required]) throw new Error(`Required: ${required}`)
    const bytes = buildCodevalancheModelCatalogDocument({
      revision: Number(options["--revision"]),
      generatedAt: options["--generated-at"],
      additions: options["--additions"] ? JSON.parse(fs.readFileSync(options["--additions"], "utf8")) : [],
      previous: options["--previous"] ? fs.readFileSync(options["--previous"], "utf8") : null,
    })
    const out = path.resolve(options["--out"])
    fs.mkdirSync(path.dirname(out), { recursive: true })
    fs.writeFileSync(out, bytes)
    const parsed = parseOrThrow(bytes)
    process.stdout.write(`${JSON.stringify({ out, revision: parsed.revision, models: parsed.models.length, sha256: crypto.createHash("sha256").update(bytes).digest("hex") })}\n`)
    return
  }
  if (command === "sign") {
    const [catalogPath, signaturePath] = rest
    if (!catalogPath || !signaturePath || rest.length !== 2) throw new Error("Usage: model-catalog.mjs sign catalog.json catalog.json.sig")
    const configured = process.env.CODEVALANCHE_HARNESS_MANIFEST_SIGNING_PRIVATE_KEY
    if (!configured) throw new Error("model_catalog_signing_key_required")
    const key = crypto.createPrivateKey(readSigningKey(configured.trim()))
    if (key.asymmetricKeyType !== "ed25519") throw new Error("model_catalog_signing_key_invalid")
    const bytes = fs.readFileSync(catalogPath, "utf8")
    fs.writeFileSync(signaturePath, `${signCodevalancheModelCatalog(bytes, key)}\n`)
    process.stdout.write(`${JSON.stringify({ signaturePath, revision: parseOrThrow(bytes).revision })}\n`)
    return
  }
  if (command === "verify") {
    const schemaOnly = rest[0] === "--schema-only"
    const catalogPath = schemaOnly ? rest[1] : rest[0]
    const signaturePath = schemaOnly ? null : rest[1]
    if (!catalogPath || (!schemaOnly && !signaturePath)) throw new Error("Usage: model-catalog.mjs verify --schema-only catalog.json | catalog.json catalog.json.sig [--public-key public.pem]")
    const bytes = fs.readFileSync(catalogPath, "utf8")
    const parsed = parseCodevalancheRemoteModelCatalog(bytes)
    if (!parsed.ok) throw new Error(parsed.code)
    if (!schemaOnly) {
      const keyArg = rest.indexOf("--public-key")
      const trustedKeyPems = keyArg < 0
        ? catalogVerificationKeys(parseCodevalancheHarnessManifestTrustedKeys(fs.readFileSync(path.join(repo, "desktop/runtime-packs", CODEVALANCHE_HARNESS_MANIFEST_TRUSTED_KEYS_FILE), "utf8")).map((key) => key.publicKeyPem))
        : rest[keyArg + 1] ? [fs.readFileSync(rest[keyArg + 1], "utf8")] : []
      if (!verifyCodevalancheModelCatalog(bytes, fs.readFileSync(signaturePath, "utf8"), trustedKeyPems)) throw new Error("model_catalog_signature_invalid")
    }
    process.stdout.write(`${JSON.stringify({ revision: parsed.catalog.revision, models: parsed.catalog.models.length, skipped: parsed.skipped, schemaOnly })}\n`)
    return
  }
  throw new Error("Usage: model-catalog.mjs build | sign | verify")
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) main(process.argv.slice(2))
