#!/usr/bin/env node
/**
 * The harness registry has ONE author: the TypeScript modules below. This
 * script writes the JSON the Rust crate `codevalanche-harness-registry`
 * embeds (`include_str!("registry.json")`), so Rust never restates a list.
 *
 *   lib/ai/codevalancheHarnessIds.ts             harness ids
 *   lib/ai/codevalancheHarnessRegistry.ts        one descriptor per harness
 *   lib/ai/codevalancheApiKeyHarnessGateways.ts  API-key gateways
 *   lib/ai/providerIdentity.ts                   driver ids and aliases
 *   lib/ai/codevalancheNativePermission.ts       native permission harnesses
 *   lib/desktop/codevalancheDesktopProviderCatalog.ts  provider label, kind, key need
 *   lib/desktop/codevalancheDesktopSettings.ts   default provider rows (order, on/off)
 *
 * Usage:
 *   node --experimental-strip-types scripts/contracts/generate-harness-registry.mts          regenerate
 *   node --experimental-strip-types scripts/contracts/generate-harness-registry.mts --check  compare bytes, write nothing
 * Exit codes: 0 in sync, 1 drift.
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const REGISTRY_JSON = "desktop/native/rust/codevalanche-harness-registry/src/registry.json"
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")

export async function buildHarnessRegistryData() {
  const registry = await import("../../lib/ai/codevalancheHarnessRegistry.ts")
  const gateways = await import("../../lib/ai/codevalancheApiKeyHarnessGateways.ts")
  const identity = await import("../../lib/ai/providerIdentity.ts")
  const permission = await import("../../lib/ai/codevalancheNativePermission.ts")
  const catalog = await import("../../lib/desktop/codevalancheDesktopProviderCatalog.ts")
  const settings = await import("../../lib/desktop/codevalancheDesktopSettings.ts")
  return {
    schema: "codevalanche.harness-registry@1",
    harnesses: registry.CODEVALANCHE_HARNESS_REGISTRY,
    harnessIds: registry.CODEVALANCHE_HARNESS_IDS,
    apiKeyGateways: gateways.CODEVALANCHE_API_KEY_HARNESS_GATEWAYS,
    apiKeyGatewayMaxRetries: gateways.CODEVALANCHE_API_KEY_GATEWAY_MAX_RETRIES,
    providerDriverIds: identity.CODEVALANCHE_PROVIDER_DRIVER_IDS,
    providerAliases: identity.CODEVALANCHE_PROVIDER_ALIAS_REGISTER,
    nativePermissionHarnessIds: permission.CODEVALANCHE_NATIVE_PERMISSION_HARNESS_IDS,
    providers: catalog.listCodevalancheDesktopAiProviders()
      .map(({ id, label, kind, secretRequired }) => ({ id, label, kind, secretRequired })),
    defaultProviderRows: settings.createDefaultCodevalancheDesktopSettings().providers,
  }
}

export async function renderHarnessRegistryJson(): Promise<string> {
  return JSON.stringify(await buildHarnessRegistryData(), null, 1) + "\n"
}

/** `null` when registry.json matches the TypeScript authors byte for byte. */
export async function harnessRegistryDrift(root = ROOT): Promise<string | null> {
  const expected = await renderHarnessRegistryJson()
  const file = path.join(root, REGISTRY_JSON)
  const actual = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""
  if (actual === expected) return null
  return `${REGISTRY_JSON} is out of date with lib/ai/*: run node --experimental-strip-types scripts/contracts/generate-harness-registry.mts`
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--check")) {
    const drift = await harnessRegistryDrift()
    if (drift) {
      console.error(drift)
      process.exit(1)
    }
    console.log(`${REGISTRY_JSON} is in sync`)
  } else {
    fs.writeFileSync(path.join(ROOT, REGISTRY_JSON), await renderHarnessRegistryJson())
    console.log(`wrote ${REGISTRY_JSON}`)
  }
}
