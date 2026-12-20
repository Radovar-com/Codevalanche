import type { CodevalancheDedicatedAgentArtifact } from "./codevalancheDedicatedAgentInstall.ts"

export type CodevalancheDedicatedAcpAgent = { id: "grok-build" | "opencode" | "muse" | "kimi-code" | "antigravity"; label: string; artifact: CodevalancheDedicatedAgentArtifact }
  | { id: "pi"; label: string; package: string; version: string }
const grok: CodevalancheDedicatedAcpAgent = {
  id: "grok-build", label: "Grok Build", artifact: {
    agentId: "grok-build", version: "1.0.62", publisherManifest: "https://registry.npmjs.org/@xai-official%2Fgrok-win32-x64/1.0.62",
    source: "https://registry.npmjs.org/@xai-official/grok-win32-x64/-/grok-win32-x64-1.0.62.tgz", format: "tar",
    command: "package/bin/grok.exe", compressedCommand: "package/bin/grok.exe.br", args: ["--no-auto-update", "agent", "stdio"],
    checksum: { algorithm: "sha512", hex: "cb4dd1815c20d77ae35cf4cf56ba0398028ff47fa024afb6302f3126034a470f5a577c12e1e10ca961f7914cb1c81c3ddf39403ef0d60a048d9838358f577663" },
  },
}
const opencode: CodevalancheDedicatedAcpAgent = { id: "opencode", label: "OpenCode", artifact: {
  agentId: "opencode", version: "1.19.3", publisherManifest: "https://api.github.com/repos/anomalyco/opencode/releases/tags/v1.19.3",
  source: "https://github.com/anomalyco/opencode/releases/download/v1.19.3/opencode-windows-x64.zip", format: "zip", command: "opencode.exe",
  args: ["serve", "--hostname", "127.0.0.1", "--port", "0"], checksum: { algorithm: "sha256", hex: "e4ce9117f55fc068414513789f8c7d1049f855d7518bb4e350b9170a3a20d8c3" },
} }

const kimi: CodevalancheDedicatedAcpAgent = { id: "kimi-code", label: "Kimi Code", artifact: {
  agentId: "kimi-code", version: "2.3.0", publisherManifest: "https://github.com/MoonshotAI/kimi-code/releases/download/%40moonshot-ai/kimi-code%402.3.0/kimi-code-win32-x64.zip.sha256",
  source: "https://github.com/MoonshotAI/kimi-code/releases/download/%40moonshot-ai/kimi-code%402.3.0/kimi-code-win32-x64.zip",
  format: "zip", command: "kimi.exe", args: ["acp"], checksum: { algorithm: "sha256", hex: "12ea32ea0cc0f878628c6dc64d007df5ec4f24abb5563136946007e4b7b02dff" },
} }
/** Google's own `agy` build, as its auto-updater manifest names it. */
const antigravity: CodevalancheDedicatedAcpAgent = { id: "antigravity", label: "Antigravity", artifact: {
  agentId: "antigravity", version: "1.5.13", publisherManifest: "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json",
  source: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.13-5999302598852608/windows-x64/cli_windows_x64.exe",
  format: "file", command: "agy.exe", args: ["acp"],
  checksum: { algorithm: "sha512", hex: "6b80a17a2bc34a969ed9ba31500a8201b0b4aad3e7fe061374022d161fec8bd7de49b6dc069a6ac67a90632e8671bbe860a7e94309bc5adbc536d27a75a86b58" },
} }
const pi = { id: "pi", label: "Pi", package: "@earendil-works/pi-coding-agent@1.3.0", version: "1.3.0" } satisfies CodevalancheDedicatedAcpAgent
const muse: CodevalancheDedicatedAcpAgent = { id: "muse", label: "Muse Code", artifact: {
  agentId: "muse", version: "1.4.11-R6667.1", publisherManifest: "https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=1.4.11-R6667.1&file=manifest.json",
  source: "https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=1.4.11-R6667.1&file=muse-x86-windows.exe",
  format: "file", command: "muse.exe", args: ["serve"], checksum: { algorithm: "sha256", hex: "8844783f7e02b2f6b21ad0d60eefb1ddda392576f11fa811ae95e1448bcfa1f8" },
} }

/** Implemented platform pins with actual version/ACP/refusal probes, including pins that are not offered on that platform. */
function listCodevalancheDedicatedAcpAgentPins(platform: string, arch: string): readonly CodevalancheDedicatedAcpAgent[] {
  return platform === "win32" && arch === "x64" ? structuredClone([grok, opencode, pi, muse, kimi, antigravity]) : []
}
/** Muse Code refuses every tool run without its sandbox, and no Windows sandbox is qualified: it is never offered there. */
export function codevalancheDedicatedAcpAgentOffered(agentId: string, platform: string): boolean {
  return !(platform === "win32" && (agentId === "muse" || agentId === "dedicated:muse"))
}
/** Setup offers: the pins a user can actually run on this platform. No auth or Projects qualification. */
export function listCodevalancheDedicatedAcpAgents(platform: string, arch: string): readonly CodevalancheDedicatedAcpAgent[] {
  return listCodevalancheDedicatedAcpAgentPins(platform, arch).filter(agent => codevalancheDedicatedAcpAgentOffered(agent.id, platform))
}
export function codevalancheDedicatedAcpAgentLabel(agentId: string): string | null {
  return [grok, opencode, pi, muse, kimi, antigravity].find(agent => agentId === "dedicated:" + agent.id)?.label ?? null
}
export function codevalancheDedicatedAcpArtifactAllowed(agentId: string, installation: Record<string, unknown> | null): boolean {
  if (agentId === "dedicated:pi") return installation?.agentId === "pi" && installation.version === pi.version
    && installation.source === pi.package && installation.distribution === "npx" && installation.installScripts === "disabled"
  if (agentId === "dedicated:antigravity" && codevalancheUserAntigravityInstallation(installation)) return true
  const agent = [grok, opencode, muse, kimi, antigravity].find(candidate => agentId === "dedicated:" + candidate.id)
  if (!agent || !("artifact" in agent) || installation?.integrity !== "verified_publisher_checksum") return false
  const pin = agent.artifact, observed = installation.checksum
  return installation.agentId === pin.agentId && installation.version === pin.version && installation.source === pin.source
    && installation.publisherManifest === pin.publisherManifest && observed !== null && typeof observed === "object" && !Array.isArray(observed)
    && (observed as Record<string, unknown>).algorithm === pin.checksum.algorithm && (observed as Record<string, unknown>).hex === pin.checksum.hex
}

/** The person's own self-updating `agy` (Google's installer), used as it is: mirrors the runtime's `user_antigravity::is_user_installation`. */
function codevalancheUserAntigravityInstallation(installation: Record<string, unknown> | null): boolean {
  const command = installation?.command, args = installation?.args, version = installation?.version
  return installation?.agentId === "antigravity" && installation.distribution === "user" && installation.integrity === "user_install"
    && Array.isArray(args) && args.length === 1 && args[0] === "acp" && typeof version === "string" && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/u.test(version)
    && typeof command === "string" && /^(?:[A-Za-z]:[\\/]|\\\\|\/)/u.test(command)
    && (/[\\/]agy\.exe$/iu.test(command) || /[\\/]agy$/u.test(command))
}

/** One source of descriptive driver identity for the existing external-agent instance owner. */
export function codevalancheExternalAgentRoute(agentId: string) {
  return agentId === "dedicated:pi" ? { driverId: "pi" as const, harnessId: "pi" as const, protocol: "pi_rpc" as const }
    : agentId === "dedicated:muse" ? { driverId: "muse" as const, harnessId: "muse" as const, protocol: "muse_msp" as const }
    : agentId === "dedicated:opencode" ? { driverId: "opencode" as const, harnessId: "opencode" as const, protocol: "opencode_http" as const }
      : { driverId: "acp" as const, harnessId: "acp" as const, protocol: "acp" as const }
}
