import { findCodevalancheHarness } from "../../../../lib/ai/codevalancheHarnessRegistry.ts"

/**
 * The CLI inventory row (`cliId`) a configured connection runs through: the
 * harness's own `version.cliId` from the registry, else the Coding Plan's
 * ZCode, else the harness or driver id itself. Up to 1.1.36 this was written
 * three times in AiConnectionsSettings and only one copy knew ZCode, so a
 * Z.ai Coding Plan row without a harness showed no installation or version.
 */
export function aiConnectionCliId(entry: { readonly harnessId?: string | null; readonly driverId: string }): string {
  const cliId = entry.harnessId ? findCodevalancheHarness(entry.harnessId)?.version.cliId : null
  if (cliId) return cliId
  if (entry.driverId === "zai-plan") return "zcode"
  return entry.harnessId ?? entry.driverId
}

/**
 * The provider whose logo an AI app on this PC wears (round 2, owner, 9 Nov
 * 2026, #12): the same marks the connection rows and the model picker draw.
 * Kimi CLI is Moonshot's; ZCode is Z.ai's Coding Plan app. An unknown CLI
 * gets no logo rather than a borrowed one.
 */
const AI_CONNECTION_CLI_PROVIDER = { codex: "codex", claude: "anthropic-cli", gemini: "gemini", kimi: "moonshot", zcode: "zai-plan" } as const
export function aiConnectionCliProvider(cliId: string): (typeof AI_CONNECTION_CLI_PROVIDER)[keyof typeof AI_CONNECTION_CLI_PROVIDER] | null {
  return Object.hasOwn(AI_CONNECTION_CLI_PROVIDER, cliId) ? AI_CONNECTION_CLI_PROVIDER[cliId as keyof typeof AI_CONNECTION_CLI_PROVIDER] : null
}
