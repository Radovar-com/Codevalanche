import type { CodevalancheDesktopHarnessCommands } from "./codevalancheDesktopHarnessCommandsClient.ts"

/** Source-backed mechanism support, distinct from a session's enabled setting.
 * Neither these sources nor model capacity report an effective session threshold;
 * the meter takes one only from Codex's own `config/read` (F5, 10 Oct 2026).
 * Codex: rust-v0.156.1/core/src/session/context_window.rs; Claude: the native
 * compact-window probe cited in codevalanche-desktop-claude-local-context-window,
 * and https://code.claude.com/docs/en/how-claude-code-works#when-context-fills-up.
 * Codex's app-owned RPC remains separate from TUI enumeration; the qualified
 * native0.160 schema and empty-home precondition probe retain thread/compact/start.
 */
export function resolveCodevalancheNativeCompactionCapability(catalog: CodevalancheDesktopHarnessCommands | null | undefined) {
  const qualifiedLocalCodexAdapter = catalog?.harnessId === "codex" && catalog.provenance.kind === "codevalanche-local"
    && Boolean(catalog.identity.runtimeVersion && catalog.identity.runtimeFingerprint)
    && catalog.limitations.includes("native-compaction-protocol-v1")
  const nativeCatalog = (catalog?.status === "ready" || catalog?.status === "partial")
    && (catalog.provenance.kind === "codex-pinned" || catalog.provenance.kind === "claude-native" || qualifiedLocalCodexAdapter)
  const manual = Boolean(nativeCatalog && (catalog?.status === "ready" || catalog?.status === "partial")
    && catalog.commands.some(row => row.name === "compact" && row.delivery?.kind === "native"))
  const automatic = nativeCatalog && (catalog?.harnessId === "codex" || catalog?.harnessId === "claude-code") ? "supported" : "unknown"
  return { manual, automatic } as const
}
