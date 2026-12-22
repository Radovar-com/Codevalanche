import assert from "node:assert/strict"
import { verify } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"
import { resolveCodevalancheLocalAiCatalogRow } from "../../app/studio/settings/_components/codevalancheDesktopLocalAiLibraryModel.ts"
import { normalizeCodevalancheDesktopLocalAiBrowseArtifact } from "../../lib/desktop/local-models/codevalancheDesktopLocalAiBrowseInstalls.ts"

const packs = new URL("../../desktop/runtime-packs/", import.meta.url)
const key = readFileSync(new URL("codevalanche-pack-signing-public.pem", packs))
for (const target of ["x64", "arm64"]) {
  test("channel signature and model support on " + target, () => {
    const file = "llama-" + target + ".v1.json"
    const raw = readFileSync(new URL(file, packs), "utf8").replace(/\r\n/g, "\n")
    const sig = Buffer.from(readFileSync(new URL(file + ".sig", packs), "utf8").trim(), "base64")
    assert.equal(verify(null, Buffer.from(raw), key, sig), true)
    assert.equal(verify(null, Buffer.from(raw + " "), key, sig), false)
    const release = JSON.parse(raw)
    assert.deepEqual(release.descriptor.arch, [target])
    for (const arch of ["lfm3", "muse-glimmer", "nemochonk"]) assert.ok(release.architectures.includes(arch))
    assert.ok(!release.architectures.includes("dflash"))
  })
}

test("auxiliary files cannot masquerade as standalone downloads", () => {
  const name = "Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf"
  const id = "lmstudio-community/Muse-Glimmer-1.5-30B-GGUF"
  const model = { repoId: id, file: name, quant: "Q4_K", sha256: "a".repeat(64), sizeBytes: 16e9,
    revision: "b".repeat(40), displayName: "Muse", architecture: "muse-glimmer" }
  assert.equal(normalizeCodevalancheDesktopLocalAiBrowseArtifact(model).ok, true)
  assert.equal(normalizeCodevalancheDesktopLocalAiBrowseArtifact({ ...model, file: "dflash-" + name }).ok, false)
})

test("an errored runtime must never be shown as running", () => {
  const row = resolveCodevalancheLocalAiCatalogRow({
    installed: true, downloadable: true, job: null, launchWithheld: false, isDefault: true,
    updateAvailable: false, pendingActions: [], preparingEngine: false,
    controls: { status: "error", statusLabel: "Error", primaryControl: "unload", primaryLabel: null,
      primaryDisabled: false, primaryReason: null, runtimeHoldsModel: true,
      fileOperationsDisabled: true, fileOperationsReason: null },
  })
  assert.equal(row.state.key, "settings.localModels.library.needsRecovery")
  assert.equal(row.tone, "attention")
  assert.equal(row.primary?.action, "stop_model")
})
