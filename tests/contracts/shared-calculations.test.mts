import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { resolveTextModelProviderId } from "../../lib/ai/textModelProviderIds.ts"
import { verifyCodevalancheDesktopCliUpdateRouteDerivation } from "../../lib/desktop/codevalancheDesktopCliQualification.ts"
import { selectCodevalancheAcpDistribution } from "../../lib/desktop/codevalancheAcpRegistry.ts"
import {
  createDefaultCodevalancheDesktopSettings,
  evaluateCodevalancheDesktopProviderReadiness,
  normalizeCodevalancheDesktopLocalAiRoleDefaults,
} from "../../lib/desktop/codevalancheDesktopSettings.ts"
import { isCodevalancheDesktopHostPtyOwner } from "../../lib/desktop/host-contract/codevalancheDesktopHostPtySchemas.ts"
import { estimateCodevalancheDesktopLocalAiFit } from "../../lib/desktop/local-models/codevalancheDesktopLocalAiFit.ts"
import { validateCodevalancheLocalAiModelSettingsPatch } from "../../lib/desktop/local-models/codevalancheDesktopLocalAiModelRuntimeSettings.ts"

// The engine answers the same files in its own tests: see the *_shared_tests.rs beside each calculation.
const cases = (name: string) => JSON.parse(readFileSync(
  new URL("../fixtures/contracts/shared-calculations/" + name + ".json", import.meta.url), "utf8"))
const orNull = <T,>(run: () => T): T | null => {
  try { return run() } catch (refusal) { return refusal instanceof Error ? null : assert.fail("not a refusal") }
}

test("local model settings are accepted and refused as the engine does", () => {
  for (const { patch, valid } of cases("local-model-settings")) {
    const accepted = orNull(() => { validateCodevalancheLocalAiModelSettingsPatch(patch); return true }) === true
    assert.equal(accepted, valid, JSON.stringify(patch))
  }
})

test("a model that cannot fit is the same one in the library and in the catalog", () => {
  for (const { sizeGiB, memoryGiB, willNotFit } of cases("local-model-fit")) {
    const fingerprint = Object.fromEntries(Object.entries(memoryGiB)
      .map(([name, value]) => [name, typeof value === "number" ? value * 1024 ** 3 : value])) as never
    const verdict = estimateCodevalancheDesktopLocalAiFit({ sizeBytes: sizeGiB * 1024 ** 3, fingerprint })
    assert.equal(verdict === "willNotFit", willNotFit, JSON.stringify({ sizeGiB, memoryGiB, verdict }))
  }
})

test("a model id names the same provider on the screen and in the shared report", () => {
  for (const [id, provider] of cases("model-provider")) assert.equal(orNull(() => resolveTextModelProviderId(id)), provider, id)
})

test("a provider is ready or refused for the same reason in Settings and in the engine", () => {
  for (const { providerId, preference, status, expect } of cases("provider-readiness")) {
    const defaults = createDefaultCodevalancheDesktopSettings()
    const settings = { ...defaults, providers: [{ providerId, ...preference }] } as typeof defaults
    const readiness = evaluateCodevalancheDesktopProviderReadiness(settings, providerId, status ? [{ providerId, ...status }] : [])
    assert.deepEqual({ status: readiness.status, message: readiness.message, kind: readiness.connection?.kind }, expect,
      JSON.stringify({ providerId, preference, status }))
  }
})

test("the saved local model roles are read as the engine writes them", () => {
  for (const { input, roles } of cases("local-model-roles")) assert.deepEqual(normalizeCodevalancheDesktopLocalAiRoleDefaults(input), roles)
})

test("every update route the engine may send, and every reason for having none, is read", () => {
  for (const { route, valid } of cases("cli-update-route")) {
    assert.equal(verifyCodevalancheDesktopCliUpdateRouteDerivation(route), valid, JSON.stringify(route))
  }
})

test("the Studio offers an agent the way the engine installs it", () => {
  for (const { platform, arch, distribution, expected } of cases("acp-distribution").cases) {
    const selected: Record<string, unknown> = { ...selectCodevalancheAcpDistribution({ id: "a", name: "A", version: "1", distribution }, platform, arch) }
    // Whether the publisher named a checksum follows from the checksum itself.
    if (selected.kind === "binary") assert.equal(selected.integrity, selected.sha256 ? "publisher_checksum" : "not_provided")
    delete selected.integrity
    assert.deepEqual(selected, expected)
  }
})

test("the Studio accepts the terminal owners the shell accepts", () => {
  const { valid, invalid } = cases("pty-owner")
  for (const owner of valid) assert.equal(isCodevalancheDesktopHostPtyOwner(owner), true, JSON.stringify(owner))
  for (const owner of invalid) assert.equal(isCodevalancheDesktopHostPtyOwner(owner), false, JSON.stringify(owner))
})
