import path from "node:path"
import { createHash } from "node:crypto"
import { z } from "zod"
import { createCodevalancheDesktopAcpConnections, type CodevalancheDesktopAcpConnection } from "./codevalancheDesktopAcpConnections.ts"
import { codevalancheAcpDedicatedIntegration, selectCodevalancheAcpDistribution, type CodevalancheAcpRegistryEntry } from "./codevalancheAcpRegistry.ts"
import { createCodevalancheAcpEnvironment } from "./codevalancheAcpEnvironment.ts"
import type { CodevalancheAcpRegistrySnapshot } from "./codevalancheAcpRegistry.ts"
import { codevalancheAcpInstalledArtifactAllowed, CODEVALANCHE_ACP_API_KEY_PROVIDERS } from "./codevalancheAcpAuthPolicy.ts"
import { CodevalancheConnectionInstanceIdSchema } from "../ai/codevalancheConnectionsContracts.ts"
import { isCodevalancheConnectionRunEnvironmentEligibleForNewRun } from "./codevalancheConnectionsRunCredentials.ts"
import type { CodevalancheDedicatedAcpAgent } from "./codevalancheDedicatedAcpAgent.ts"
import { codevalancheExternalAgentRoute } from "./codevalancheDedicatedAcpAgent.ts"
import { codevalancheDedicatedNativeProviderId } from "./codevalancheDedicatedAgentEnvironment.ts"
import { CodevalancheAcpLaunchArgumentsSchema, CodevalancheAcpLaunchEnvironmentSchema } from "./codevalancheAcpLaunchInputs.ts"

const common = { requestId: z.string().uuid(), agentId: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/u), label: z.string().trim().max(256) }
const credentialReference = z.object({ connectionId: CodevalancheConnectionInstanceIdSchema, providerId: z.enum(CODEVALANCHE_ACP_API_KEY_PROVIDERS) }).strict()
const requestSchema = z.discriminatedUnion("kind", [
  z.object({ ...common, kind: z.literal("registry") }).strict(),
  z.object({ ...common, kind: z.literal("dedicated"), agentId: z.enum(["grok-build", "opencode", "pi", "muse", "kimi-code", "antigravity"]),
    credential: credentialReference.optional(), nativeProviderId: z.enum(["openai", "github-copilot"]).optional() }).strict(),
  z.object({ ...common, kind: z.literal("manual"), command: z.string().min(1).refine(value => path.isAbsolute(value)),
    args: CodevalancheAcpLaunchArgumentsSchema, environment: CodevalancheAcpLaunchEnvironmentSchema,
    credential: credentialReference.optional() }).strict(),
])
export type CodevalancheAcpSetupRequest = z.infer<typeof requestSchema>
type CodevalancheAcpSetupLaunch = NonNullable<CodevalancheDesktopAcpConnection["launch"]>
export type CodevalancheAcpSetupDependencies = {
  dedicated?: (agentId: string) => CodevalancheDedicatedAcpAgent | undefined
  installDedicated?: (agent: CodevalancheDedicatedAcpAgent, home: string) => Promise<{ command: string; args: string[]; environment: Record<string, string>; installation: Record<string, unknown> }>
  registry?: () => Promise<CodevalancheAcpRegistrySnapshot>
  install?: (entry: CodevalancheAcpRegistryEntry, home: string) => Promise<{ command: string; args: string[]; environment: Record<string, string>; installation: Record<string, unknown> }>
  probe?: (launch: CodevalancheAcpSetupLaunch, home: string, authentication?: { agentId: string; methodId: string }, installation?: Record<string, unknown> | null) => Promise<NonNullable<CodevalancheDesktopAcpConnection["probe"]>>
}

/** Reserve once, install and initialize; a late result cannot overwrite a newer configuration. */
export async function connectCodevalancheDesktopAcp(input: { root: string; request: unknown }, deps: CodevalancheAcpSetupDependencies) {
  const request = requestSchema.parse(input.request), store = createCodevalancheDesktopAcpConnections(input.root)
  const dedicated = request.kind === "dedicated" ? deps.dedicated?.(request.agentId) : undefined
  if (request.kind === "dedicated" && !dedicated) throw new Error("platform_unsupported")
  if (request.kind === "dedicated" && ((request.agentId === "kimi-code" || request.agentId === "antigravity") && (request.credential || request.nativeProviderId)
    || request.agentId === "grok-build" && (request.nativeProviderId || request.credential && request.credential.providerId !== "grok")
    || (request.agentId === "pi" || request.agentId === "muse") && !request.credential
    || request.agentId === "muse" && request.credential?.providerId !== "meta"
    || request.agentId === "opencode" && !request.credential && !request.nativeProviderId
    || request.credential && request.nativeProviderId)) throw new Error("acp_auth_method_forbidden")
  let entry: CodevalancheAcpRegistryEntry | undefined, registryRevision: string | null = null
  if (request.kind === "registry") {
    if (codevalancheAcpDedicatedIntegration(request.agentId)) throw new Error("acp_dedicated_integration_required")
    const registry = await deps.registry?.()
    entry = registry?.entries.find(value => value.id === request.agentId)
    if (!entry || !registry?.revision) throw new Error("acp_registry_unavailable")
    const distribution = selectCodevalancheAcpDistribution(entry, process.platform, process.arch)
    if (distribution.kind === "unavailable") throw new Error(distribution.reason)
    registryRevision = registry.revision
  } else if (request.kind === "manual") {
    // Validate literal settings before reserving anything. Secrets use their existing custody owner.
    createCodevalancheAcpEnvironment({ source: {}, home: input.root, overrides: request.environment })
  }
  const created = store.create({ requestId: request.requestId, agentId: request.kind + ":" + request.agentId,
    label: request.label || dedicated?.label || entry?.name || request.agentId, registryRevision,
    requestFingerprint: createHash("sha256").update(JSON.stringify([request, registryRevision])).digest("hex") })
  if (created.state === "initialized") return created
  if (created.state === "installing") throw new Error("acp_configuration_busy")
  let pending = store.update(created.connectionId, created.revision, { state: "installing", error: null })
  const home = path.join(input.root, "acp-homes", created.connectionId)
  try {
    const installed = created.launch ? { ...created.launch, installation: created.installation }
      : dedicated ? await deps.installDedicated?.(dedicated, home)
      : request.kind === "manual" ? { command: request.command, args: request.args, environment: request.environment, installation: null }
      : await deps.install?.(entry!, home)
    if (!installed || !deps.probe) throw new Error("acp_setup_unavailable")
    const credential = request.kind === "manual" || request.kind === "dedicated" ? request.credential : undefined
    const route = codevalancheExternalAgentRoute(created.agentId)
    const launch: CodevalancheAcpSetupLaunch = { command: installed.command, args: installed.args, environment: installed.environment,
      ...(dedicated ? { dedicatedAgent: dedicated.id, ...(route.protocol === "acp" ? {} : { protocol: route.protocol,
        nativeProviderId: request.kind === "dedicated" && request.credential ? codevalancheDedicatedNativeProviderId(request.credential.providerId) ?? undefined
          : request.kind === "dedicated" ? request.nativeProviderId : undefined }) } : {}),
      credentialConnectionId: credential?.connectionId ?? null, ...(credential ? { credentialProviderId: credential.providerId } : {}) }
    pending = store.update(created.connectionId, pending.revision, { launch, installation: installed.installation })
    if (!codevalancheAcpInstalledArtifactAllowed(created.agentId, installed.installation)) throw new Error("acp_publisher_checksum_required")
    const probe = dedicated ? await deps.probe(launch, home, undefined, installed.installation) : await deps.probe(launch, home)
    if (!isCodevalancheConnectionRunEnvironmentEligibleForNewRun(probe)) throw new Error("acp_key_binding_changed")
    return store.update(created.connectionId, pending.revision, { state: "initialized", launch, installation: installed.installation, probe, error: null })
  } catch (error) {
    const code = error instanceof Error && /^(?:acp_[a-z0-9_]{1,80}|platform_unsupported|distribution_unsupported)$/u.test(error.message)
      ? error.message : "acp_initialize_failed"
    // Failure publication is also conditional; never roll back another action.
    const current = store.get(created.connectionId)
    if (current?.state === "installing" && (current.revision === pending.revision || JSON.stringify(current.launch) === JSON.stringify(pending.launch))) {
      store.update(created.connectionId, current.revision, { state: "failed", error: code })
    }
    throw new Error(code)
  }
}
