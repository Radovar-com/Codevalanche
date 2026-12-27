import { z } from "zod"
import { terminalShells200 } from "../generated/contracts/workspace-routes/desktop-information.ts"
import { terminalShellsRequest } from "../generated/contracts/workspace-routes/desktop-information-routes.ts"
import {
  CODEVALANCHE_DESKTOP_SHELL_LABELS,
  CODEVALANCHE_DESKTOP_SHELLS,
  codevalancheDesktopTerminalPlatform,
} from "./platform/terminal.ts"
import type { CodevalancheDesktopDetectedShell } from "./codevalancheDesktopTerminalShellCatalog.ts"

const current = terminalShells200.shape
const row = current.shells.element.shape
const detected = z.looseObject({ ...row, executablePath: row.executablePath.refine(value => value.trim().length > 0) })
const reply = terminalShells200.extend({
  error: z.never().optional(), code: z.never().optional(), errorInfo: z.never().optional(),
  platform: current.platform.min(1).optional(),
  shells: z.array(detected).max(terminalShellsRequest.limits.maxShells),
})

export function readDetectedShells(value: unknown): CodevalancheDesktopDetectedShell[] | null {
  const result = reply.safeParse(value)
  if (!result.success) return null
  const { platform, shells } = result.data
  const allowed = platform === undefined ? CODEVALANCHE_DESKTOP_SHELLS : codevalancheDesktopTerminalPlatform(platform).shellOrder
  const seen = new Set<string>()
  const rows: CodevalancheDesktopDetectedShell[] = []
  for (const row of shells) {
    if (!allowed.includes(row.shell) || seen.has(row.shell)) return null
    seen.add(row.shell)
    rows.push({ ...row, label: CODEVALANCHE_DESKTOP_SHELL_LABELS[row.shell] })
  }
  return rows
}
