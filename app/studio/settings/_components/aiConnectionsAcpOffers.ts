import { codevalancheAcpDedicatedIntegration, selectCodevalancheAcpDistribution, type CodevalancheAcpRegistryEntry } from "../../../../lib/desktop/codevalancheAcpRegistry.ts"
import type { CodevalancheConfiguredConnection } from "../../../../lib/ai/codevalancheConfiguredConnections.ts"
import type { AiConnectionsConnectValues, AiConnectionsOffer, AiConnectionsResult } from "./aiConnectionsUiContracts.ts"
import { codevalancheExternalAgentRoute } from "../../../../lib/desktop/codevalancheDedicatedAcpAgent.ts"
import { z } from "zod"
import { Listing, Offer, OK } from "../../../../lib/generated/contracts/workspace-routes/acp-offers.ts"

// Keep the Studio allowlist, including the historical Muse identifier.
const displayOffer = Offer.extend({
  id: Offer.shape.id.pipe(z.enum(["grok-build", "opencode", "pi", "muse", "kimi-code", "antigravity"])),
  label: Offer.shape.label.min(1).max(256),
  version: Offer.shape.version.min(1).max(128),
  installed: Offer.shape.installed.unwrap().pipe(z.literal(true)).optional(),
})
const maxOffers = 16
const AiConnectionsDedicatedAcpOffersSchema = z.array(displayOffer).max(maxOffers)
export type AiConnectionsDedicatedAcpOffers = z.output<typeof AiConnectionsDedicatedAcpOffersSchema>
const absent = z.never().optional()
const displayListing = Listing.extend({
  agents: z.array(displayOffer.nullable().catch(null)).max(maxOffers),
  error: absent, errorCode: absent, code: absent, errorInfo: absent, issues: absent,
})

export async function readDedicatedAcpOffers(response: Response) {
  if (!response.ok || response.status !== OK) return null
  const raw: unknown = await response.json()
  const data = displayListing.safeParse(raw).data
  if (data?.ok !== true) return null
  // A damaged list is not an authoritative empty catalog. Keep good neighbours.
  const rows = data.agents.filter(row => row !== null)
  return data.agents.length && !rows.length ? null : rows
}

export type AiConnectionsDedicatedAgentId = z.infer<typeof AiConnectionsDedicatedAcpOffersSchema>[number]["id"]
export const aiConnectionsDedicatedOfferId = (agentId: AiConnectionsDedicatedAgentId) => agentId === "grok-build" ? "agent:grok" : "agent:" + agentId

/** Shipped setup actions from the server's current platform, separate from the registry's release channel. */
export function buildAiConnectionsDedicatedAcpOffers(input: {
  agents: unknown; entries: readonly CodevalancheConfiguredConnection[]
  connect: (agentId: AiConnectionsDedicatedAgentId, label: string, requestId?: string, dedicated?: Extract<AiConnectionsConnectValues, { method: "acp" }>["dedicated"]) => Promise<AiConnectionsResult>
}): AiConnectionsOffer[] {
  const parsed = AiConnectionsDedicatedAcpOffersSchema.safeParse(input.agents)
  if (!parsed.success) return []
  return parsed.data.map(agent => ({ id: aiConnectionsDedicatedOfferId(agent.id), driverId: codevalancheExternalAgentRoute("dedicated:" + agent.id).driverId, category: "agents", title: agent.label,
    description: { key: "settings.aiConnections.connectDescription" }, method: "acp", supportsAdditional: true,
    methodLabel: { key: agent.id === "grok-build" || agent.id === "kimi-code" || agent.id === "antigravity" ? "settings.aiConnections.method.official_login" : agent.id === "opencode" ? "settings.aiConnections.acpMethod" : "settings.aiConnections.method.api_key" },
    ...(agent.id === "grok-build" || agent.id === "opencode" || agent.id === "pi" || agent.id === "muse" ? { dedicatedAgent: agent.id } : {}),
    ...(agent.id === "pi" || agent.id === "muse" ? { advancedOnly: true } : {}),
    // An agent already installed on this PC (the person's own `agy`) is connected, not installed again.
    submitLabel: agent.installed ? { key: "settings.plugins.connector.connect" } : { key: "settings.cli.installAction", values: { label: agent.label } },
    existingConnectionIds: input.entries.filter(entry => entry.externalAgent?.agentId === "dedicated:" + agent.id).map(entry => entry.connectionId),
    connect: values => values.method !== "acp" ? Promise.reject(new Error("connection_method_mismatch")) : values.dedicated
      ? input.connect(agent.id, values.label, values.requestId, values.dedicated) : input.connect(agent.id, values.label, values.requestId),
  }))
}

export type AiConnectionsAcpCatalogRuntime = { platform: string; arch: string; npx: boolean; uvx: boolean }
export function buildAiConnectionsAcpCatalogRows(input: {
  agents: readonly CodevalancheAcpRegistryEntry[]; runtime: AiConnectionsAcpCatalogRuntime; search?: string;
  offers: readonly AiConnectionsOffer[]; entries: readonly CodevalancheConfiguredConnection[];
  connect: (agentId: string, label: string, requestId?: string) => Promise<AiConnectionsResult>;
}): { id: string; title: string; version: string; offer: AiConnectionsOffer | null; reason: string | null }[] {
  const dedicatedOffer: Record<string, string> = { "claude-code": "account:claude-code", codex: "account:codex", "gemini-cli": "native:gemini-primary",
    cursor: "agent:cursor", grok: "agent:grok", opencode: "agent:opencode", antigravity: "agent:antigravity", pi: "agent:pi", "kimi-code": "agent:kimi-code" }
  type Row = { id: string; title: string; version: string; offer: AiConnectionsOffer | null; reason: string | null }
  return input.agents.filter(agent => (agent.id + " " + agent.name).toLocaleLowerCase().includes((input.search ?? "").toLocaleLowerCase())).flatMap((agent): Row[] => {
    const base = { id: agent.id, title: agent.name, version: agent.version }
    const dedicated = codevalancheAcpDedicatedIntegration(agent.id)
    if (dedicated) {
      // A registry alias whose dedicated integration is not offered here (Cursor, Antigravity, Muse off its platform) is not shown at all.
      const offer = input.offers.find(offer => offer.id === dedicatedOffer[dedicated]) ?? null
      return offer ? [{ ...base, offer, reason: null }] : []
    }
    const distribution = selectCodevalancheAcpDistribution(agent, input.runtime.platform, input.runtime.arch)
    if (distribution.kind === "unavailable") return [{ ...base, offer: null, reason: distribution.reason }]
    if (distribution.kind === "binary" && !distribution.sha256) return [{ ...base, offer: null, reason: "publisher_checksum_missing" }]
    if ((distribution.kind === "npx" || distribution.kind === "uvx") && !input.runtime[distribution.kind]) return [{ ...base, offer: null, reason: "package_manager_missing" }]
    const offer: AiConnectionsOffer = { id: "acp:" + agent.id, driverId: "acp", category: "agents", title: agent.name,
      description: { key: "settings.aiConnections.connectDescription" }, method: "acp", supportsAdditional: true,
      submitNotice: { key: "settings.aiConnections.acpThirdPartyNotice" },
      existingConnectionIds: input.entries.filter(entry => entry.externalAgent?.agentId === "registry:" + agent.id).map(entry => entry.connectionId),
      connect: values => input.connect(agent.id, values.label, values.method === "acp" ? values.requestId : undefined) }
    return [{ ...base, offer, reason: null }]
  })
}
