/**
 * Audit CT-03 (26 Sep 2026): CODEX ASKING FOR MORE ACCESS IS NOT A COMMAND.
 *
 * `item/permissions/requestApproval` asks the person to widen what the turn may
 * reach -- the network, or folders outside the project -- and its answer is a
 * grant: `{ permissions, scope }` (the pinned codex 0.156.1
 * `PermissionsRequestApprovalResponse`, where `permissions` is required). It was
 * routed with the command approvals: a "Run command" card with no command, and
 * a `{ decision }` answer that does not parse, so Allow never granted anything.
 *
 * Allow grants exactly what was asked, for this turn (Allow once) or the rest of
 * the session (Allow for session); Deny grants nothing.
 */

import type { CodevalancheDesktopNativeApprovalDecision } from "./codevalancheDesktopNativeApprovalBridge.ts"
import { isRecord } from "../isRecord.ts"

export const CODEX_PERMISSIONS_APPROVAL_METHOD = "item/permissions/requestApproval"

export type CodexPermissionsApprovalResponse = {
  readonly permissions: { readonly network?: Record<string, unknown>; readonly fileSystem?: Record<string, unknown> }
  readonly scope: "turn" | "session"
}

export function buildCodexPermissionsApprovalResponse(
  requested: unknown,
  decision: CodevalancheDesktopNativeApprovalDecision,
): CodexPermissionsApprovalResponse {
  if (decision === "deny") return { permissions: {}, scope: "turn" }
  const asked = isRecord(requested) ? requested : {}
  return {
    permissions: {
      ...(isRecord(asked.network) ? { network: asked.network } : {}),
      ...(isRecord(asked.fileSystem) ? { fileSystem: asked.fileSystem } : {}),
    },
    scope: decision === "allow_session" ? "session" : "turn",
  }
}

/** Whether the request asks for the network (the card's scope is then `network`). */
export function codexPermissionsRequestAsksForNetwork(requested: unknown): boolean {
  return isRecord(requested) && isRecord(requested.network) && requested.network.enabled === true
}

/** What the card shows in place of a command: the access asked for, one line each. */
export function describeCodexPermissionsRequest(requested: unknown): string | undefined {
  if (!isRecord(requested)) return undefined
  const lines: string[] = []
  if (codexPermissionsRequestAsksForNetwork(requested)) lines.push("Network access")
  const fileSystem = isRecord(requested.fileSystem) ? requested.fileSystem : null
  if (fileSystem) {
    const paths = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : []
    for (const item of paths(fileSystem.read)) lines.push(`Read ${item}`)
    for (const item of paths(fileSystem.write)) lines.push(`Write ${item}`)
    for (const entry of Array.isArray(fileSystem.entries) ? fileSystem.entries.filter(isRecord) : []) {
      const target = isRecord(entry.path) ? entry.path : {}
      const where = typeof target.path === "string" ? target.path
        : typeof target.pattern === "string" ? target.pattern
          : typeof target.value === "string" ? target.value
            : null
      if (!where) continue
      const access = entry.access === "write" ? "Write" : entry.access === "deny" ? "Deny" : "Read"
      lines.push(`${access} ${where}`)
    }
  }
  return lines.length > 0 ? [...new Set(lines)].join("\n") : undefined
}
