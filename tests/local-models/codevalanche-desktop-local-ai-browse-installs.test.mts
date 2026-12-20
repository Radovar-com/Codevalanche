import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import {
  buildCodevalancheBrowseInstallPullArtifact,
  deriveCodevalancheBrowseInstallId,
  deriveCodevalancheBrowseInstallTag,
  findCodevalancheDesktopLocalAiBrowseInstall,
  listCodevalancheDesktopLocalAiBrowseInstalls,
  normalizeCodevalancheDesktopLocalAiBrowseArtifact,
  projectCodevalancheBrowseInstallAsCatalogModel,
  registerCodevalancheDesktopLocalAiBrowseInstall,
  removeCodevalancheDesktopLocalAiBrowseInstall,
} from "../../lib/desktop/local-models/codevalancheDesktopLocalAiBrowseInstalls.ts"

const VALID_INPUT = {
  repoId: "lmstudio-community/gemma-4-E4B-it-GGUF",
  file: "gemma-4-E4B-it-Q4_K_M.gguf",
  quant: "Q4_K_M",
  sha256: "A".repeat(64),
  sizeBytes: 5_335_291_936,
  revision: "99210a71094c6aa8559f764e0cadedd7d89de94d",
  displayName: "Gemma 4 E4B Q4_K_M",
  architecture: "gemma4",
  contextLength: 131072,
  licenseId: "apache-2.0",
}

test("browse install tags and ids are deterministic, grammatical and collision-hedged", () => {
  const tag = deriveCodevalancheBrowseInstallTag(VALID_INPUT.repoId, VALID_INPUT.quant)
  assert.equal(tag, "lmstudio-community.gemma-4-e4b-it-gguf:q4_k_m")
  assert.equal(deriveCodevalancheBrowseInstallTag(VALID_INPUT.repoId, VALID_INPUT.quant), tag)
  const id = deriveCodevalancheBrowseInstallId(VALID_INPUT.repoId, VALID_INPUT.quant)
  assert.equal(id, "hf-lmstudio-community-gemma-4-e4b-it-gguf-q4_k_m")
  // Very long coordinates truncate with a content hash instead of colliding.
  const longRepo = `${"a".repeat(90)}/${"b".repeat(120)}`
  const longTag = deriveCodevalancheBrowseInstallTag(longRepo, "Q4_K_M")
  const [name] = longTag.split(":")
  assert.ok(name.length <= 64)
  assert.notEqual(
    deriveCodevalancheBrowseInstallTag(`${"a".repeat(90)}/x`, "Q4_K_M"),
    deriveCodevalancheBrowseInstallTag(`${"a".repeat(90)}/y`, "Q4_K_M"),
  )
})

test("artifact normalization admits the exact spec and refuses each lie by name", () => {
  const accepted = normalizeCodevalancheDesktopLocalAiBrowseArtifact(VALID_INPUT)
  assert.ok(accepted.ok)
  assert.equal(accepted.spec.sha256, "a".repeat(64), "digest normalizes to lowercase")
  assert.equal(
    accepted.spec.url,
    "https://huggingface.co/lmstudio-community/gemma-4-E4B-it-GGUF/resolve/99210a71094c6aa8559f764e0cadedd7d89de94d/gemma-4-E4B-it-Q4_K_M.gguf",
    "the URL is minted from the immutable revision, never accepted from the caller",
  )
  assert.equal(accepted.spec.modelId, `creator-local:${accepted.spec.tag}`)

  const refusalCode = (input: Partial<typeof VALID_INPUT>) => {
    const outcome = normalizeCodevalancheDesktopLocalAiBrowseArtifact({ ...VALID_INPUT, ...input })
    assert.equal(outcome.ok, false)
    return outcome.ok === false ? outcome.code : ""
  }
  assert.equal(refusalCode({ repoId: "no-slash" }), "browse_repo_invalid")
  assert.equal(refusalCode({ file: "../evil.gguf" }), "browse_file_invalid")
  assert.equal(refusalCode({ file: "model.bin" }), "browse_file_invalid")
  assert.equal(refusalCode({ quant: "!!" }), "browse_quant_invalid")
  assert.equal(refusalCode({ sha256: "zz" }), "browse_sha256_invalid")
  assert.equal(refusalCode({ sizeBytes: 0 }), "browse_size_invalid")
  assert.equal(refusalCode({ revision: "main" }), "browse_revision_invalid")
  assert.equal(refusalCode({ displayName: " " }), "browse_display_name_invalid")
  assert.equal(refusalCode({ architecture: "made-up-arch" }), "browse_architecture_unsupported")
  // Unknown architecture (null) keeps the optimism the resolver already has.
  assert.ok(normalizeCodevalancheDesktopLocalAiBrowseArtifact({ ...VALID_INPUT, architecture: null }).ok)
})

test("the durable register survives round trips and feeds resolution and pulls", () => {
  const root = mkdtempSync(path.join(tmpdir(), "cv-browse-installs-"))
  const env = { ...process.env, CODEVALANCHE_DESKTOP_USER_DATA_DIR: root } as NodeJS.ProcessEnv
  try {
    assert.deepEqual(listCodevalancheDesktopLocalAiBrowseInstalls(env), [])
    const accepted = normalizeCodevalancheDesktopLocalAiBrowseArtifact(VALID_INPUT)
    assert.ok(accepted.ok)
    registerCodevalancheDesktopLocalAiBrowseInstall(accepted.spec, env)

    const listed = listCodevalancheDesktopLocalAiBrowseInstalls(env)
    assert.equal(listed.length, 1)
    assert.deepEqual(listed[0], accepted.spec)
    assert.equal(findCodevalancheDesktopLocalAiBrowseInstall(accepted.spec.tag, env)?.modelId, accepted.spec.modelId)
    assert.equal(findCodevalancheDesktopLocalAiBrowseInstall(accepted.spec.modelId, env)?.tag, accepted.spec.tag)
    assert.equal(findCodevalancheDesktopLocalAiBrowseInstall("missing:tag", env), null)

    // Re-registering the same model replaces, never duplicates.
    registerCodevalancheDesktopLocalAiBrowseInstall({ ...accepted.spec, displayName: "Renamed" }, env)
    const replaced = listCodevalancheDesktopLocalAiBrowseInstalls(env)
    assert.equal(replaced.length, 1)
    assert.equal(replaced[0].displayName, "Renamed")

    // The catalog-model projection speaks the shape every resolver consumes.
    const model = projectCodevalancheBrowseInstallAsCatalogModel(accepted.spec)
    assert.equal(model.tag, accepted.spec.tag)
    assert.equal(model.downloadable, true)
    assert.equal(model.gguf?.sha256, accepted.spec.sha256)
    assert.equal(model.gguf?.sourceRevision?.commit, VALID_INPUT.revision)
    assert.equal(model.agent?.contextWindowTokens, 131072)

    // The pull artifact is field-for-field what the Rust door validates.
    const artifact = buildCodevalancheBrowseInstallPullArtifact(accepted.spec)
    assert.equal(artifact.id, accepted.spec.id)
    assert.equal(artifact.sha256, accepted.spec.sha256)
    assert.equal(artifact.architectureRunnable, true)
    assert.equal(artifact.revision, VALID_INPUT.revision)

    removeCodevalancheDesktopLocalAiBrowseInstall(accepted.spec.modelId, env)
    assert.deepEqual(listCodevalancheDesktopLocalAiBrowseInstalls(env), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
