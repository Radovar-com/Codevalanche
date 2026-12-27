/**
 * What the PC-load screens say, decided once and without React (18 Dec 2026).
 *
 * - The sidebar notice appears only when the PC's overall pressure is elevated
 *   or severe. Its first line is the worst signal in plain words, the others
 *   follow; under them, what uses the most, each with "Force stop" when it is a
 *   run Codevalanche can stop.
 * - "Hide" is remembered per machine: until it clears (back the next time the
 *   pressure drops to none and rises again), for an hour, or until tomorrow.
 * - The Machine load card shows the processor, the memory left and each drive's
 *   free space, coloured by the same three levels.
 */
import { writeCodevalancheWebStorageItem } from "../../../lib/ui/codevalancheRenamedWebStorage.ts"
import { formatCodevalancheBytes } from "../../../lib/localization/codevalancheDisplayFormat.ts"
import type { CodevalancheStudioLocaleKey } from "../../../lib/localization/codevalancheStudioLocaleKeys.ts"
import type {
  CodevalancheHostLoadHeavyRun,
  CodevalancheHostLoadLevel,
  CodevalancheHostLoadSignalId,
  CodevalancheHostLoadSnapshot,
} from "./codevalancheHostLoadSource.ts"

export type CodevalancheHostLoadTranslate = (key: Extract<CodevalancheStudioLocaleKey, `studio.hostLoad.${string}`>, values?: Record<string, string>) => string

const SIGNAL_ORDER: readonly CodevalancheHostLoadSignalId[] = ["memory", "cpu", "disk", "io"]
const RANK: Record<CodevalancheHostLoadLevel, number> = { none: 0, elevated: 1, severe: 2 }

export function formatCodevalancheHostLoadPercent(percent: number, locale?: string): string {
  const value = Math.min(100, Math.max(0, Number.isFinite(percent) ? percent : 0)) / 100
  try {
    return new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 }).format(value)
  } catch {
    return `${Math.round(value * 100)}%`
  }
}

/** A size never breaks between its number and its unit ("2.1 GB" stays on one line in a narrow sidebar). */
function bytes(value: number, locale?: string): string {
  return formatCodevalancheBytes(value, { locale, wholeFromTen: true }).replace(/ /gu, " ")
}

// ---------------------------------------------------------------------------
// The sidebar notice
// ---------------------------------------------------------------------------

export type CodevalancheHostPressureNoticeView = {
  level: "elevated" | "severe"
  title: string
  details: string[]
  items: {
    id: string
    label: string
    detail: string
    /** The run Stop would end now; null when nothing of this one can be stopped (the button is not drawn). */
    runId: string | null
  }[]
}

/**
 * Which run "Force stop" ends for one heavy entry. The sampler's `runId` is the
 * run that STARTED the process: for an agent kept alive between turns that can
 * be an earlier, finished turn. So the product asks the running-work list for
 * the conversation's live run instead (`resolveCodevalancheHostLoadStopTarget`).
 */
export type CodevalancheHostLoadStopTarget = (run: CodevalancheHostLoadHeavyRun) => string | null

/** Without a resolver (Vitrina, tests) the sampler's own run id stands, for runs of agents only. */
const sampledRunId: CodevalancheHostLoadStopTarget = run => run.kind === "other" ? null : run.runId

export function buildCodevalancheHostPressureNoticeView(
  snapshot: CodevalancheHostLoadSnapshot | null,
  t: CodevalancheHostLoadTranslate,
  locale?: string,
  stopTarget: CodevalancheHostLoadStopTarget = sampledRunId,
): CodevalancheHostPressureNoticeView | null {
  if (!snapshot) return null
  const overall = snapshot.pressure.overall
  if (overall === "none") return null
  const raised = SIGNAL_ORDER
    .map((id, order) => ({ id, order, level: snapshot.pressure[id].level }))
    .filter(signal => signal.level !== "none")
    .sort((a, b) => RANK[b.level] - RANK[a.level] || a.order - b.order)
  const sentences = raised.map(signal => t(`studio.hostLoad.signal.${signal.id}.${signal.level as "elevated" | "severe"}`))
  const [title = t("studio.hostLoad.notice.fallback"), ...details] = sentences
  return {
    level: overall,
    title,
    details,
    items: snapshot.heaviest.map((run, index) => ({
      id: run.runId ?? run.conversationId ?? `${run.kind}:${index}`,
      label: run.label,
      detail: t("studio.hostLoad.notice.runUsage", {
        cpu: formatCodevalancheHostLoadPercent(run.cpuPercent, locale),
        memory: bytes(run.memoryBytes, locale),
      }),
      runId: stopTarget(run),
    })),
  }
}

// ---------------------------------------------------------------------------
// "Hide", per machine
// ---------------------------------------------------------------------------

export const CODEVALANCHE_HOST_PRESSURE_HIDDEN_STORAGE_KEY = "codevalanche.studio.host-pressure-hidden.v1"
export const CODEVALANCHE_HOST_PRESSURE_HOUR_MS = 60 * 60 * 1000

export type CodevalancheHostPressureHideChoice = "untilClear" | "hour" | "tomorrow"
export type CodevalancheHostPressureHidden = { mode: "untilClear" } | { mode: "until"; until: number }

type StorageLike = Pick<Storage, "getItem" | "setItem">

/** The next local midnight: "until tomorrow" is the person's tomorrow, not UTC's. */
export function nextCodevalancheLocalMidnight(nowMs: number): number {
  const date = new Date(nowMs)
  date.setHours(24, 0, 0, 0)
  return date.getTime()
}

export function hideCodevalancheHostPressure(choice: CodevalancheHostPressureHideChoice, nowMs: number): CodevalancheHostPressureHidden {
  if (choice === "untilClear") return { mode: "untilClear" }
  return { mode: "until", until: choice === "hour" ? nowMs + CODEVALANCHE_HOST_PRESSURE_HOUR_MS : nextCodevalancheLocalMidnight(nowMs) }
}

function readAll(storage: StorageLike | null): Record<string, CodevalancheHostPressureHidden> {
  if (!storage) return {}
  try {
    const parsed = JSON.parse(storage.getItem(CODEVALANCHE_HOST_PRESSURE_HIDDEN_STORAGE_KEY) ?? "{}") as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const out: Record<string, CodevalancheHostPressureHidden> = {}
    for (const [host, value] of Object.entries(parsed as Record<string, unknown>)) {
      const entry = value as Record<string, unknown> | null
      if (entry?.mode === "untilClear") out[host] = { mode: "untilClear" }
      else if (entry?.mode === "until" && typeof entry.until === "number" && Number.isFinite(entry.until)) out[host] = { mode: "until", until: entry.until }
    }
    return out
  } catch {
    return {}
  }
}

export function readCodevalancheHostPressureHidden(storage: StorageLike | null, hostName: string): CodevalancheHostPressureHidden | null {
  return readAll(storage)[hostName] ?? null
}

export function writeCodevalancheHostPressureHidden(storage: StorageLike | null, hostName: string, hidden: CodevalancheHostPressureHidden | null): void {
  if (!storage) return
  const all = readAll(storage)
  if (hidden) all[hostName] = hidden
  else delete all[hostName]
  // A full or blocked storage only means "hide" lasts for this window.
  writeCodevalancheWebStorageItem(storage, CODEVALANCHE_HOST_PRESSURE_HIDDEN_STORAGE_KEY, JSON.stringify(all))
}

/**
 * Whether the notice stays hidden now, and what remains remembered. "Until it
 * clears" ends the moment the pressure is back to none, so the next rise shows
 * the notice again; a timed hide ends at its time.
 */
export function resolveCodevalancheHostPressureHidden(
  hidden: CodevalancheHostPressureHidden | null,
  overall: CodevalancheHostLoadLevel | null,
  nowMs: number,
): { hidden: boolean; keep: CodevalancheHostPressureHidden | null } {
  if (!hidden) return { hidden: false, keep: null }
  if (hidden.mode === "until") return hidden.until > nowMs ? { hidden: true, keep: hidden } : { hidden: false, keep: null }
  if (overall === "none") return { hidden: false, keep: null }
  return { hidden: true, keep: hidden }
}

// ---------------------------------------------------------------------------
// The Machine load card
// ---------------------------------------------------------------------------

export type CodevalancheMachineLoadMeterView = {
  id: string
  label: string
  value: string
  fraction: number | null
  level: CodevalancheHostLoadLevel
  levelLabel?: string
  usedByCodevalanche?: boolean
}

function levelLabel(level: CodevalancheHostLoadLevel, t: CodevalancheHostLoadTranslate): string | undefined {
  return level === "none" ? undefined : t(`studio.hostLoad.card.level.${level}`)
}

// A drive under pressure is short of space, so its row names that instead of a generic "High".
function driveLevelLabel(level: CodevalancheHostLoadLevel, t: CodevalancheHostLoadTranslate): string | undefined {
  return level === "none" ? undefined : t(`studio.hostLoad.card.drive.${level}`)
}

function share(used: number, total: number): number | null {
  return total > 0 ? Math.min(1, Math.max(0, used / total)) : null
}

export function buildCodevalancheMachineLoadView(
  snapshot: CodevalancheHostLoadSnapshot,
  t: CodevalancheHostLoadTranslate,
  locale?: string,
): CodevalancheMachineLoadMeterView[] {
  const { cpu, memory } = snapshot
  const cpuLevel = snapshot.pressure.cpu.level
  const memoryLevel = snapshot.pressure.memory.level
  return [
    {
      id: "cpu",
      label: t("studio.hostLoad.card.cpu"),
      value: formatCodevalancheHostLoadPercent(cpu.usedPercent, locale),
      fraction: cpu.usedPercent / 100,
      level: cpuLevel,
      levelLabel: levelLabel(cpuLevel, t),
    },
    {
      id: "memory",
      label: t("studio.hostLoad.card.memory"),
      value: t("studio.hostLoad.card.freeOfTotal", { free: bytes(memory.availableBytes, locale), total: bytes(memory.totalBytes, locale) }),
      fraction: share(memory.totalBytes - memory.availableBytes, memory.totalBytes),
      level: memoryLevel,
      levelLabel: levelLabel(memoryLevel, t),
    },
    // The drive Codevalanche works on first, then the others in the shell's order.
    ...[...snapshot.drives]
      .sort((a, b) => Number(b.usedByCodevalanche) - Number(a.usedByCodevalanche))
      .map(drive => ({
        id: `drive:${drive.mount}`,
        label: drive.mount,
        value: t("studio.hostLoad.card.freeOfTotal", { free: bytes(drive.freeBytes, locale), total: bytes(drive.totalBytes, locale) }),
        fraction: share(drive.totalBytes - drive.freeBytes, drive.totalBytes),
        level: drive.level,
        levelLabel: driveLevelLabel(drive.level, t),
        usedByCodevalanche: drive.usedByCodevalanche,
      })),
  ]
}
