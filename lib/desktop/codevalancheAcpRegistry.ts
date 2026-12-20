import { z } from "zod"
import { isCodevalancheAcpJsonValue } from "./acpProtocolValidation.ts"
import { normalizeConversationSearchNeedle } from "../codevalanche/workspace/workspaceConversationSearchText.ts"

export const CODEVALANCHE_ACP_REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json"
export class CodevalancheAcpRegistryError extends Error {
  readonly code = "acp_registry_invalid"
  constructor() { super("acp_registry_invalid") }
}
const text = z.string().max(16_384)
const args = z.array(text).max(256).optional()
const env = z.record(z.string(), text).optional()
const https = text.refine(value => {
  try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password && !url.hash }
  catch { return false }
})
const relativeCommand = text.min(1).refine(value => !/^[\\/]|:/u.test(value) && [...value].every(character => character.charCodeAt(0) >= 32)
  && !value.split(/[\\/]/u).includes(".."))
const binary = z.object({ archive: https, cmd: relativeCommand, args, env,
  sha256: z.string().regex(/^[a-fA-F0-9]{64}$/u).optional() }).passthrough()
const distribution = z.object({
  npx: z.object({ package: text.min(1), args, env }).passthrough().optional(),
  uvx: z.object({ package: text.min(1), args, env }).passthrough().optional(),
  binary: z.record(z.string(), binary).optional(),
}).passthrough()
const entry = z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/u), name: z.string().min(1).max(256),
  version: z.string().regex(/^[0-9][A-Za-z0-9.+_-]{0,127}$/u), distribution,
  description: z.string().max(128 * 1024).optional(), license: text.optional(), repository: https.optional(), website: https.optional(),
}).passthrough().superRefine((value, context) => {
  const npm = value.distribution.npx?.package, uv = value.distribution.uvx?.package
  if (npm && (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*@[^@]+$/u.test(npm) || !npm.endsWith("@" + value.version))) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["distribution", "npx", "package"], message: "Exact registry version required" })
  }
  if (uv && (!/^[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[A-Za-z0-9,._-]+\])?(?:==|@)[^=@]+$/u.test(uv)
    || !["==", "@"].some(separator => uv.endsWith(separator + value.version)))) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["distribution", "uvx", "package"], message: "Exact registry version required" })
  }
})
const schema = z.object({ version: z.literal("1.0.0"), agents: z.array(entry).max(10_000) }).passthrough()
  .refine(value => new Set(value.agents.map(agent => agent.id)).size === value.agents.length)
export type CodevalancheAcpRegistry = z.infer<typeof schema>
export type CodevalancheAcpRegistryEntry = z.infer<typeof entry>
export type CodevalancheAcpRegistrySnapshot = {
  state: "live" | "cached" | "unavailable"; entries: CodevalancheAcpRegistry["agents"]
  source: typeof CODEVALANCHE_ACP_REGISTRY_URL; fetchedAt: number | null; ageMs: number | null; revision: string | null
}

/** Metadata remains inert. A valid entry is neither an installation nor an auth/execution qualification. */
export function parseCodevalancheAcpRegistry(value: unknown): CodevalancheAcpRegistry {
  if (!isCodevalancheAcpJsonValue(value)) throw new CodevalancheAcpRegistryError()
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new CodevalancheAcpRegistryError()
  return parsed.data
}
export function searchCodevalancheAcpRegistry(registry: CodevalancheAcpRegistry, query: string): readonly CodevalancheAcpRegistryEntry[] {
  const terms = normalizeConversationSearchNeedle(query).split(/\s+/u).filter(Boolean)
  return registry.agents.filter(agent => terms.every(term => normalizeConversationSearchNeedle([agent.id, agent.name, agent.description ?? ""].join(" ")).includes(term)))
}
type CodevalancheAcpDistribution =
  | { kind: "binary"; archive: string; command: string; args: readonly string[]; env: Readonly<Record<string, string>>;
      integrity: "publisher_checksum" | "not_provided"; sha256: string | null }
  | { kind: "npx" | "uvx"; package: string; args: readonly string[]; env: Readonly<Record<string, string>> }
  | { kind: "unavailable"; reason: "platform_unsupported" | "distribution_unsupported" }
export function selectCodevalancheAcpDistribution(agent: CodevalancheAcpRegistryEntry, platform: string, arch: string): CodevalancheAcpDistribution {
  const os = ({ win32: "windows", darwin: "darwin", linux: "linux" } as Readonly<Record<string, string>>)[platform]
  const cpu = ({ x64: "x86_64", arm64: "aarch64" } as Readonly<Record<string, string>>)[arch]
  const own = os && cpu ? agent.distribution.binary?.[os + "-" + cpu] : null
  if (own) return { kind: "binary", archive: own.archive, command: own.cmd, args: [...(own.args ?? [])], env: { ...own.env },
    integrity: own.sha256 ? "publisher_checksum" : "not_provided", sha256: own.sha256?.toLowerCase() ?? null }
  for (const kind of ["npx", "uvx"] as const) {
    const pkg = agent.distribution[kind]
    if (pkg) return { kind, package: pkg.package, args: [...(pkg.args ?? [])], env: { ...pkg.env } }
  }
  return { kind: "unavailable", reason: agent.distribution.binary ? "platform_unsupported" : "distribution_unsupported" }
}
/** Aliases route to dedicated setup; this map grants no capability and never creates a second executor. */
export function codevalancheAcpDedicatedIntegration(agentId: string): string | null {
  const dedicated: Readonly<Record<string, string>> = {
    "claude-acp": "claude-code", "codex-acp": "codex", gemini: "gemini-cli", cursor: "cursor", "grok-build": "grok",
    grok: "grok", opencode: "opencode", "antigravity-acp": "antigravity", "pi-acp": "pi",
  }
  return Object.hasOwn(dedicated, agentId) ? dedicated[agentId]! : null
}
