import assert from "node:assert/strict"
import { verify } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"
import { resolveCodevalancheLocalAiCatalogRow } from "../../app/studio/settings/_components/codevalancheDesktopLocalAiLibraryModel.ts"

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
