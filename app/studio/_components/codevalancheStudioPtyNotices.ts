/**
 * The terminal panel's own sentences (Q82, lot D, D5).
 *
 * The installed 0.2.7820 printed `codevalanche_pty_invalid_input` in red where a
 * sentence belonged: the hook passed the host's code through whenever it had no
 * English text for it. Every line the panel shows now comes from here as a
 * Studio locale key the person reads in their own language; the host's code (or
 * a sentence the host wrote, such as a blocked plan's reason) rides along only
 * for the panel's Details disclosure.
 *
 * Pure and renderer-safe: no React, no DOM, no bridge. The surface translates.
 */

import type { CodevalancheMessageValues } from "@/lib/localization/codevalancheLocaleMessages.ts"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys.ts"

export type CodevalancheStudioPtyNotice = Readonly<{
  /** The plain sentence. */
  key: CodevalancheStudioLocaleKey
  values?: CodevalancheMessageValues
  /** The host's code or the local reason. Shown under Details, never in the sentence. */
  code: string | null
  /** A sentence the HOST wrote (a blocked plan's reason). Details only. */
  detail?: string | null
}>

export function createCodevalancheStudioPtyNotice(
  key: CodevalancheStudioLocaleKey,
  code: string | null = null,
  extra: { values?: CodevalancheMessageValues; detail?: string | null } = {},
): CodevalancheStudioPtyNotice {
  return { key, code, ...(extra.values ? { values: extra.values } : {}), ...(extra.detail ? { detail: extra.detail } : {}) }
}

/** The desktop app gave this window no terminal at all. */
export const CODEVALANCHE_STUDIO_PTY_UNAVAILABLE_NOTICE = createCodevalancheStudioPtyNotice(
  "studio.terminal.error.unavailable",
  "pty_bridge_unavailable",
)

/**
 * Why a start (or the plan before it) did not produce a running shell.
 *
 * Every code without a sentence of its own - `codevalanche_pty_invalid_input`
 * included - reads as "could not start" with the code under Details, never as
 * the code itself. That now includes `codevalanche_pty_approval_required`: it
 * used to be the person's own "no" in the host's "Start a terminal?" prompt
 * ("You didn't approve the terminal"), and the owner removed that prompt on
 * 7 Oct 2026, so no person is asked and that sentence would be untrue.
 */
export function describeCodevalancheStudioPtyStartFailure(code: string | null | undefined): CodevalancheStudioPtyNotice {
  const reason = typeof code === "string" && code.trim() ? code.trim() : null
  switch (reason) {
    case "codevalanche_pty_native_unavailable":
      return createCodevalancheStudioPtyNotice("studio.terminal.error.componentMissing", reason)
    case "codevalanche_pty_owner_required":
    case "codevalanche_pty_owner_invalid":
      return createCodevalancheStudioPtyNotice("studio.terminal.error.ownerUnconfirmed", reason)
    default:
      return createCodevalancheStudioPtyNotice("studio.terminal.error.couldNotStart", reason ?? "codevalanche_pty_start_failed")
  }
}

/** A plan the host blocked. Its reason is the host's sentence, so it goes to Details. */
export function describeCodevalancheStudioPtyBlockedPlan(reason: string | null | undefined): CodevalancheStudioPtyNotice {
  return createCodevalancheStudioPtyNotice("studio.terminal.error.folderNotAllowed", "codevalanche_pty_plan_blocked", {
    detail: typeof reason === "string" ? reason : null,
  })
}

/**
 * What the terminal tells the person about the OUTPUT of one shell (BUG-P14
 * E-10): shown in a status line beside the terminal, never written into xterm
 * as bytes the parser would interpret. Structured on purpose. The hook states
 * what happened and how much (kind, byte count); the surface chooses the words
 * and the number format from the reader's own language. The English the host
 * and the legacy cursor formatter write for the same facts stays out of the
 * panel.
 */
export type CodevalancheStudioPtyOutputNotice =
  /** The screen refused output, so this shell's output stopped until the terminal is reopened. */
  | Readonly<{ kind: "paused" }>
  /** Earlier output is gone for good; `missingBytes` is the running total for this shell. */
  | Readonly<{ kind: "gap"; missingBytes: number }>
  /** A reattach that could not resume this shell's output; nothing was replayed. */
  | Readonly<{ kind: "notResumed"; reason: "unavailable" | "aheadOfProduction" | "unalignedCursor" | "unknownSession" }>

export const CODEVALANCHE_STUDIO_PTY_OUTPUT_PAUSED_NOTICE: CodevalancheStudioPtyOutputNotice = Object.freeze({ kind: "paused" })

export function createCodevalancheStudioPtyGapNotice(missingBytes: number): CodevalancheStudioPtyOutputNotice {
  return { kind: "gap", missingBytes }
}

export function isSameCodevalancheStudioPtyOutputNotice(
  left: CodevalancheStudioPtyOutputNotice | null | undefined,
  right: CodevalancheStudioPtyOutputNotice | null | undefined,
): boolean {
  if (!left || !right) return left === right
  if (left.kind !== right.kind) return false
  if (left.kind === "gap" && right.kind === "gap") return left.missingBytes === right.missingBytes
  if (left.kind === "notResumed" && right.kind === "notResumed") return left.reason === right.reason
  return true
}

/**
 * The notice a replay answer calls for, or null when it was a clean resume.
 * `status` is the outcome `applyCodevalancheDesktopPtyReplay` reports: the
 * host's own refusal statuses, and the client's `unavailable` (no answer) and
 * `unresolvable` (a cursor inside a character).
 */
export function classifyCodevalancheStudioPtyReplayNotice(applied: {
  status: string
  missingBytes: number
}): CodevalancheStudioPtyOutputNotice | null {
  switch (applied.status) {
    case "gap":
      return applied.missingBytes > 0 ? createCodevalancheStudioPtyGapNotice(applied.missingBytes) : null
    case "unavailable":
      return { kind: "notResumed", reason: "unavailable" }
    case "ahead_of_production":
      return { kind: "notResumed", reason: "aheadOfProduction" }
    case "unaligned_cursor":
    case "unresolvable":
      return { kind: "notResumed", reason: "unalignedCursor" }
    case "unknown_session":
      return { kind: "notResumed", reason: "unknownSession" }
    default:
      return null
  }
}

/**
 * The sentence key and values for a notice. `formatSize` is the surface's own
 * locale-aware byte formatter, so the number and the unit follow the reader's
 * language and no bundle has to agree a sentence with a number.
 */
export function describeCodevalancheStudioPtyOutputNotice(
  notice: CodevalancheStudioPtyOutputNotice,
  formatSize: (bytes: number) => string,
): { key: CodevalancheStudioLocaleKey; values?: CodevalancheMessageValues } {
  switch (notice.kind) {
    case "paused":
      return { key: "studio.terminal.output.paused" }
    case "gap":
      return { key: "studio.terminal.output.gap", values: { size: formatSize(notice.missingBytes) } }
    case "notResumed":
      switch (notice.reason) {
        case "aheadOfProduction": return { key: "studio.terminal.output.resumeAhead" }
        case "unalignedCursor": return { key: "studio.terminal.output.resumeMismatch" }
        case "unknownSession": return { key: "studio.terminal.output.sessionGone" }
        default: return { key: "studio.terminal.output.resumeUnavailable" }
      }
  }
}
