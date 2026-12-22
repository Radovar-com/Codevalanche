import { verifyCodevalancheDesktopCliUpdateRouteDerivation } from "../../../../lib/desktop/codevalancheDesktopCliQualification.ts"
import type { CodevalancheDesktopRuntimeInventoryCli } from "../../../../lib/desktop/codevalancheDesktopRuntimeInventory.ts"

type Cli = Pick<CodevalancheDesktopRuntimeInventoryCli, "cliId" | "label" | "state" | "updateRoute">
  & Partial<Pick<CodevalancheDesktopRuntimeInventoryCli, "update" | "updateRunnable" | "installableNewer" | "recommendation" | "detectedVersion" | "executablePath">>

/**
 * f13 (pas 2, lot 4): the oldest Claude Code the whole Claude path was recorded
 * live against (tests/agents/fn3a-claude-live-recording.json). Older is "Update
 * available" on its line: a recommendation, never a block.
 */
const CLAUDE_CODE_RECOMMENDED_MINIMUM = "2.1.312"

const release = (version: string | null | undefined) => {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+ ].*)?$/u.exec(version?.trim() ?? "")
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null
}
/** True when `version` reads and is older than `floor`. */
function isCodevalancheCliVersionBelow(version: string | null | undefined, floor: string): boolean {
  const have = release(version), need = release(floor)
  if (!have || !need) return false
  for (let i = 0; i < 3; i += 1) if (have[i] !== need[i]) return have[i]! < need[i]!
  return false
}

/**
 * f14 (pas 2, lot 4): Claude Code installed with a package manager is updated by
 * that package manager, not by its own updater; its line names the command.
 * Null where Claude updates itself or the installer cannot be told from its path.
 */
export function describeAiConnectionCliUpdateCommand(cli: Cli | null | undefined): string | null {
  if (!cli || cli.cliId !== "claude" || cli.updateRoute.kind === "claude_native_self_update") return null
  const line = describeAiConnectionCliLine(cli, { automaticCliUpdates: false })
  if (line?.freshness !== "update_available") return null
  const path = (cli.executablePath ?? "").replace(/\\/gu, "/").toLowerCase()
  const pkg = "@anthropic-ai/claude-code@latest"
  if (/\/\.bun\//u.test(path)) return `bun add -g ${pkg}`
  if (/\/pnpm\//u.test(path)) return `pnpm add -g ${pkg}`
  if (/\/(?:npm|node_modules|nodejs|\.npm-global|nvm[^/]*)\//u.test(path)) return `npm install -g ${pkg}`
  return null
}

/**
 * Whether Codevalanche can move this CLI to a newer version itself, and whether
 * its Codex runtime pack route is usable. One rule for the "AI apps on this PC"
 * rows and the line under a connection's name: only Codex is updated by the app
 * (Claude Code keeps its own updater; the others are updated by their owners).
 */
export function describeAiConnectionsCliUpdate(cli: Cli): { update: boolean; pack: boolean } {
  const update = cli.state !== "missing" && cli.state !== "blocked" && cli.installableNewer === true && cli.recommendation?.canActivate !== false
    && cli.updateRunnable !== false && verifyCodevalancheDesktopCliUpdateRouteDerivation(cli.updateRoute)
    && cli.cliId === "codex"
  const pack = cli.cliId === "codex" && cli.recommendation?.canActivate !== false
    && !(cli.updateRoute.kind === "unavailable" && cli.updateRoute.reason === "unsupported_platform")
  return { update, pack }
}

/**
 * True where the bundled Codex has no update of its own on this platform (no
 * signed runtime pack exists for it): it changes only with a Codevalanche release.
 */
export function isAiConnectionCodexBundledOnly(cli: Pick<Cli, "cliId" | "updateRoute">): boolean {
  return cli.cliId === "codex" && cli.updateRoute.kind === "unavailable" && cli.updateRoute.reason === "unsupported_platform"
}

export function describeAiConnectionCliUpdateOrigin(cli: Cli, update: boolean) {
  const route = cli.updateRoute
  if (!verifyCodevalancheDesktopCliUpdateRouteDerivation(route)) return null
  if (update && cli.recommendation?.source === "manifest" && cli.recommendation.status === "accepted") {
    return "settings.cli.updateOrigin.codexFeed"
  }
  switch (route.kind) {
    case "codevalanche_release": return "settings.cli.updateOrigin.appRelease"
    case "codex_release_update": return "settings.cli.updateOrigin.codexRelease"
    case "claude_native_self_update": return "settings.cli.updateOrigin.claudeNative"
    case "unavailable": return isAiConnectionCodexBundledOnly(cli) ? "settings.cli.updateOrigin.appRelease" : null
  }
}

export type AiConnectionCliLine = {
  readonly name: string
  readonly version: string
  /** Null when no release channel answered: being offline is not news about the CLI. */
  readonly freshness: "up_to_date" | "update_available" | null
  /** True only where something really updates it on its own. */
  readonly automatic: boolean
}

/**
 * Your AIs round 2 (owner, 9 Nov 2026, #7): the AI's program, its version, whether
 * it is current and whether it updates on its own, on one quiet line under the
 * connection's name. Read from the same rows as "AI apps on this PC". Codex is
 * updated by Codevalanche while "Update CLIs automatically" is on, and so is a
 * Claude Code installed with its official installer; nothing else is said to
 * update itself.
 */
export function describeAiConnectionCliLine(cli: Cli | null | undefined, input: { readonly automaticCliUpdates: boolean }): AiConnectionCliLine | null {
  if (!cli || cli.state === "missing" || !cli.detectedVersion) return null
  const behind = cli.update?.kind === "update_available" || describeAiConnectionsCliUpdate(cli).update
    || (cli.cliId === "claude" && isCodevalancheCliVersionBelow(cli.detectedVersion, CLAUDE_CODE_RECOMMENDED_MINIMUM))
  return { name: cli.label, version: cli.detectedVersion,
    freshness: behind ? "update_available" : cli.update?.kind === "up_to_date" ? "up_to_date" : null,
    automatic: input.automaticCliUpdates && (cli.cliId === "codex" ? !isAiConnectionCodexBundledOnly(cli)
      : cli.cliId === "claude" && cli.updateRoute.kind === "claude_native_self_update"
        && !(cli.update?.kind === "unknown" && cli.update.reason === "no_release_channel")) }
}
