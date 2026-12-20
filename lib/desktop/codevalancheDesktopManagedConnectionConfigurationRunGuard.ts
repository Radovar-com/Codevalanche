import { existsSync, lstatSync } from "node:fs"
import path from "node:path"
import { readCodevalancheDesktopAccountConfiguredIdentity } from "./codevalancheDesktopAccountConfiguredIdentity.ts"
import { resolveCodevalancheDesktopCodexProfileHomeForConnection } from "./codevalancheDesktopCodexAccountProfiles.ts"
import { resolveCodevalancheDesktopQaCodexHome } from "./codevalancheDesktopCodexHome.ts"
import { resolveCodevalancheDesktopClaudeProfileHomeForConnection } from "./codevalancheDesktopClaudeAccountProfiles.ts"
import { readConfiguredNativeSlotIdentity, type CodevalancheConfiguredNativeSlot } from "./codevalancheDesktopConfiguredNativeSlots.ts"
import { acquireCodevalancheDesktopManagedConnectionSourceFence, readCodevalancheDesktopManagedConnectionConfiguration } from "./codevalancheDesktopManagedConnectionConfigurationStore.ts"

type Guard = Readonly<{
  configuredConnectionId: string | null
  canDispatchNewPrompt: () => boolean
  send: <T>(write: () => T) => T
  adopt: <T>(handoff: () => Promise<T>) => Promise<T>
}>
const SLOT: Readonly<Record<string, CodevalancheConfiguredNativeSlot>> = {
  codex: "codex-primary", "anthropic-cli": "claude-primary", gemini: "gemini-primary", "zai-plan": "zcode-primary",
  "creator-local": "creator-local", lmstudio: "lmstudio", "openai-compatible-local": "openai-compatible-local",
}
const neutral: Guard = Object.freeze({ configuredConnectionId: null, canDispatchNewPrompt: () => true, send: write => write(), adopt: handoff => handoff() })
const denied = () => new Error("managed_connection_new_run_unavailable")
const unavailable: Guard = Object.freeze({
  configuredConnectionId: null,
  canDispatchNewPrompt: () => false,
  send: () => { throw denied() },
  adopt: async () => { throw denied() },
})

/** Captures the actual existing resolver-selected home/slot once; never switches a queued selection to a sibling. */
export function captureCodevalancheDesktopManagedConnectionRunGuard(
  environment: Record<string, string | undefined>, driverId: string, legacyConnectionId?: string,
): Guard {
  const env = Object.freeze({ ...environment })
  const slot = SLOT[driverId]
  if (!slot) return neutral // API-key routes keep their independent custody/admission.
  const qaCodex = driverId === "codex" ? resolveCodevalancheDesktopQaCodexHome(env) : null
  if (qaCodex?.home === null) return unavailable
  const root = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (!root) return neutral
  const harness = driverId === "codex" ? "codex" : driverId === "anthropic-cli" ? "claude-code" : null
  let home: string | undefined
  if (harness === "codex") {
    // QA already has a single owned home, so account selection cannot inspect another one.
    home = qaCodex?.home ?? resolveCodevalancheDesktopCodexProfileHomeForConnection(legacyConnectionId, env)?.home ?? env.CODEX_HOME
  }
  if (harness === "claude-code") home = resolveCodevalancheDesktopClaudeProfileHomeForConnection(legacyConnectionId, env)?.home ?? env.CLAUDE_CONFIG_DIR
  const profilesRoot = harness ? path.join(root, harness === "codex" ? "codex-account-profiles" : "claude-account-profiles") : null
  const relative = profilesRoot && home ? path.relative(profilesRoot, path.resolve(home)) : ""
  const profileId = /^acct_[a-f0-9]{8}$/u.test(relative) ? relative : null
  const sourceKey = profileId && harness ? "profile:" + harness + ":" + profileId : "slot:" + slot
  const identityFile = profileId && profilesRoot ? path.join(profilesRoot, profileId, "codevalanche-connection.json")
    : path.join(root, "configured-connection-identities", slot + ".json")
  const readIdentity = () => profileId && harness ? readCodevalancheDesktopAccountConfiguredIdentity(harness, profileId, env) : readConfiguredNativeSlotIdentity(slot, env)
  const configuredConnectionId = readIdentity()
  const invalidIdentity = () => {
    if (readIdentity()) return false
    if (existsSync(identityFile)) return true
    try { return lstatSync(path.dirname(identityFile)).isSymbolicLink() } catch { return false }
  }
  const canDispatchNewPrompt = () => {
    if (invalidIdentity() || readIdentity() !== configuredConnectionId) return false
    const current = readCodevalancheDesktopManagedConnectionConfiguration(env)
    if (current.state === "invalid") return false
    const record = current.entries.find(row => row.connectionId === configuredConnectionId || row.sourceKey === sourceKey)
    if (!record) return true // Old profiles/slots without policy metadata preserve legacy behavior.
    return record.connectionId === configuredConnectionId && record.sourceKey === sourceKey && !record.detached && record.enabledForNewRuns
  }
  const begin = () => {
    if (!canDispatchNewPrompt()) throw denied()
    let release: () => void
    try { release = acquireCodevalancheDesktopManagedConnectionSourceFence(env, sourceKey) } catch { throw denied() }
    if (!canDispatchNewPrompt()) { release(); throw denied() }
    return release
  }
  return Object.freeze({
    configuredConnectionId, canDispatchNewPrompt,
    send<T>(write: () => T): T { const release = begin(); try { return write() } finally { release() } },
    async adopt<T>(handoff: () => Promise<T>): Promise<T> { const release = begin(); try { return await handoff() } finally { release() } },
  })
}
