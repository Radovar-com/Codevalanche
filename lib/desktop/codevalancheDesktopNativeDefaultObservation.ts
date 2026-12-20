import { createHash } from "node:crypto"
import { decodeCodevalancheAgentDefaultChoice } from "../ai/codevalancheAgentDefaultChoiceCodec.ts"
import type { CodevalancheAgentDefaultChoice } from "../ai/codevalancheProviderContracts.ts"
import { listCodevalancheDesktopCodexConfiguredAccountProfiles } from "./codevalancheDesktopCodexAccountProfiles.ts"
import { listCodevalancheDesktopClaudeConfiguredAccountProfiles } from "./codevalancheDesktopClaudeAccountProfiles.ts"
import { readConfiguredNativeSlotIdentity } from "./codevalancheDesktopConfiguredNativeSlots.ts"
import { resolveCodevalancheDesktopConfiguredAuthenticationSource, type CodevalancheConfiguredAuthenticationTarget } from "./codevalancheDesktopConfiguredAuthenticationSource.ts"
import { resolveCodevalancheDesktopClaudeCliExecutable } from "../../compat/motor-node/retained-claude/lib/desktop/codevalancheDesktopClaudeCliAuth.ts"
import { resolveCodevalancheDesktopCodexNativeExecutable } from "./codevalancheDesktopCodexNativeExecutable.ts"
import { nativeDefaultConfigurationFingerprint } from "./codevalancheDesktopNativeDefaultConfiguration.ts"

export type NativeInput = { connectionId: string; driverId: string; harnessId: string; env: Readonly<Record<string, string | undefined>>; command?: string }
const unavailable = () => new Error("native_default_configuration_unavailable")
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")

export function targetFor(connectionId: string, env: NativeInput["env"]): CodevalancheConfiguredAuthenticationTarget | null {
  const targets: CodevalancheConfiguredAuthenticationTarget[] = []
  for (const account of [...listCodevalancheDesktopCodexConfiguredAccountProfiles(env), ...listCodevalancheDesktopClaudeConfiguredAccountProfiles(env)]) {
    if (account.configuredConnectionId === connectionId) targets.push({ kind: "managed_profile", harnessId: account.harnessId,
      profileId: account.profileId, configuredConnectionId: connectionId })
  }
  for (const slot of ["codex-primary", "claude-primary"] as const) {
    if (readConfiguredNativeSlotIdentity(slot, env) === connectionId) targets.push({ kind: "native_slot", slot, configuredConnectionId: connectionId })
  }
  return targets.length === 1 ? targets[0] : null
}

export function nativeSource(input: Omit<NativeInput, "command">) {
  if (!(input.driverId === "codex" && input.harnessId === "codex"
    || input.driverId === "anthropic-cli" && input.harnessId === "claude-code")) throw unavailable()
  const target = targetFor(input.connectionId, input.env)
  // A native default never invents an ambient primary home from this process's OS user.
  if (!target || target.kind === "native_slot" && !(target.slot === "codex-primary" ? input.env.CODEX_HOME?.trim() : input.env.CLAUDE_CONFIG_DIR?.trim())) throw unavailable()
  const source = resolveCodevalancheDesktopConfiguredAuthenticationSource(target, input.env)
  if (!source || source.source.providerId !== input.driverId || source.source.detached
    || typeof source.home !== "string" || !source.env) throw unavailable()
  return source
}

export function snapshot(input: NativeInput) {
  const source = nativeSource(input)
  if (!source.source.subject || !source.source.credentialPresent) throw unavailable()
  const command = input.command ?? (input.driverId === "codex"
    ? resolveCodevalancheDesktopCodexNativeExecutable(process.cwd(), process.platform, process.arch, { stateRoot: input.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR })
    : resolveCodevalancheDesktopClaudeCliExecutable(source.env).command)
  if (!command) throw unavailable()
  const driverId = source.source.providerId
  const harnessId = driverId === "codex" ? "codex" : "claude-code"
  const fingerprint = nativeDefaultConfigurationFingerprint({ driverId, home: source.home, command, env: source.env })
  const reference = digest(["native-default-configuration-v1", input.connectionId, input.driverId, input.harnessId,
    source.source.environmentId, source.source.sourceKey, source.source.subject, fingerprint])
  // Content revision: stable over identical native configuration, not a metadata-policy revision.
  // The full 256-bit reference is always compared too; this safe integer is not an authority token.
  const configurationRevision = Number.parseInt(reference.slice(0, 13), 16) + 1
  const choice = decodeCodevalancheAgentDefaultChoice({ kind: "agent_default", connectionId: input.connectionId as CodevalancheAgentDefaultChoice["connectionId"],
    driverId, harnessId })
  if (!choice) throw unavailable()
  return { choice, source, command, nativeDefaultRef: "nd1_" + reference, configurationRevision }
}

/** Read-only configuration observation. Authentication and executor admission remain separate owners. */
export function observeCodevalancheDesktopNativeDefaultChoice(input: NativeInput): CodevalancheAgentDefaultChoice | null {
  try {
    const source = nativeSource(input)
    if (!source.source.subject || !source.source.credentialPresent) return null
    return decodeCodevalancheAgentDefaultChoice({ kind: "agent_default", connectionId: input.connectionId,
      driverId: input.driverId, harnessId: input.harnessId })
  } catch { return null }
}

export function sourceReference(input: Omit<NativeInput, "command">, source: ReturnType<typeof nativeSource>): string {
  return "ns1_" + digest(["native-source-v1", input.connectionId, input.driverId, input.harnessId, source.home,
    source.source.environmentId, source.source.sourceKey, source.source.subject])
}

export function observeCodevalancheDesktopConfiguredNativeSourceReference(input: Omit<NativeInput, "command">): string | null {
  try {
    const source = nativeSource(input)
    return source.source.subject && source.source.credentialPresent ? sourceReference(input, source) : null
  } catch { return null }
}
