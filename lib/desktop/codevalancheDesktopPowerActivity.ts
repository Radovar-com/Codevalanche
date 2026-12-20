/**
 * The typed view of the power-activity registry. THERE IS NO SECOND
 * IMPLEMENTATION HERE.
 *
 * The registry and the hold decision live in
 * `codevalancheDesktopPowerActivity.cjs`, because Electron main is their runtime
 * consumer and main is CommonJS. This module gives TypeScript callers — the
 * focused suite, and the renderer hook that publishes claims — real types over
 * the exact same functions instead of a parallel copy that can drift.
 */

import {
  CODEVALANCHE_DESKTOP_POWER_LEASE_HEARTBEAT_MS as HEARTBEAT_MS,
  CODEVALANCHE_DESKTOP_POWER_LEASE_TTL_MS as TTL_MS,
  CODEVALANCHE_DESKTOP_POWER_QUALIFYING_KINDS as QUALIFYING_KINDS,
  createCodevalancheDesktopPowerActivityRegistry as createRegistry,
  decideCodevalancheDesktopPowerHold as decideHold,
  isCodevalancheDesktopPowerQualifyingKind as isQualifyingKind,
} from "./codevalancheDesktopPowerActivity.cjs"

export type CodevalancheDesktopPowerQualifyingKind =
  | "agent_run"
  | "automation_run"

type CodevalancheDesktopPowerActivitySnapshot = {
  readonly activeTaskCount: number
  readonly kinds: readonly CodevalancheDesktopPowerQualifyingKind[]
  readonly owners: readonly string[]
}

type CodevalancheDesktopPowerRestartAuthoritySnapshot = CodevalancheDesktopPowerActivitySnapshot & {
  readonly claims: readonly {
    readonly ownerId: string
    readonly kind: CodevalancheDesktopPowerQualifyingKind
    readonly workId: string
  }[]
}

export type CodevalancheDesktopPowerClaimInput = {
  readonly kind: CodevalancheDesktopPowerQualifyingKind
  readonly workId: string
}

type CodevalancheDesktopPowerActivityRegistry = {
  /** Replaces one owner's entire claim set; a publisher is authoritative for itself. */
  publish: (input: {
    readonly ownerId: string
    readonly nowMs?: number
    readonly claims: readonly CodevalancheDesktopPowerClaimInput[]
  }) => CodevalancheDesktopPowerActivitySnapshot
  /** Drops every claim an owner holds, immediately. */
  dropOwner: (ownerId: string) => CodevalancheDesktopPowerActivitySnapshot
  /** Current truth, with expired leases removed. */
  snapshot: (nowMs?: number) => CodevalancheDesktopPowerActivitySnapshot
  /** Exact live claim identities for main-process restart acknowledgement binding. */
  authoritySnapshot: (nowMs?: number) => CodevalancheDesktopPowerRestartAuthoritySnapshot
}

type CodevalancheDesktopPowerHoldDecision = {
  readonly shouldHold: boolean
  readonly activeTaskCount: number
  readonly reason: "holding" | "setting_off" | "no_qualifying_work" | "authority_unavailable"
}

export const CODEVALANCHE_DESKTOP_POWER_LEASE_TTL_MS = TTL_MS as number
export const CODEVALANCHE_DESKTOP_POWER_LEASE_HEARTBEAT_MS = HEARTBEAT_MS as number
export const CODEVALANCHE_DESKTOP_POWER_QUALIFYING_KINDS =
  QUALIFYING_KINDS as readonly CodevalancheDesktopPowerQualifyingKind[]

export function isCodevalancheDesktopPowerQualifyingKind(
  value: unknown,
): value is CodevalancheDesktopPowerQualifyingKind {
  return isQualifyingKind(value) === true
}

export function createCodevalancheDesktopPowerActivityRegistry(
  input: { readonly leaseTtlMs?: number } = {},
): CodevalancheDesktopPowerActivityRegistry {
  return createRegistry(input) as CodevalancheDesktopPowerActivityRegistry
}

export function decideCodevalancheDesktopPowerHold(input: {
  readonly keepAwakeDuringActiveTasks: boolean
  readonly activeTaskCount: number
  readonly authorityAvailable: boolean
}): CodevalancheDesktopPowerHoldDecision {
  return decideHold(input) as CodevalancheDesktopPowerHoldDecision
}
