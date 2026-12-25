/**
 * PC resources (BRIEF-RESURSE.md, 18 Dec 2026): the renderer's side of the
 * shell's host-load sampler. The shell measures only while someone watches:
 * `watchCodevalancheHostLoad` takes a lease, renews it every 10 s, hands each
 * snapshot to its listener and gives the lease back when stopped.
 *
 * The shared type is `HostLoadSnapshot` v1. "Force stop" of a heavy run goes
 * through the existing Stop of `heaviest[i].conversationId` (its `runId` is
 * the run that started the process); nothing here ends a process.
 */
import { scheduleQuietStateRead } from "./notifications/observeStateWithQuietFallback.ts"

export type HostLoadLevel = "none" | "elevated" | "severe"
export type HostLoadSignal = { readonly level: HostLoadLevel; readonly since: number | null }
export type HostLoadRunKind = "agent" | "cli" | "localModel" | "other"

export type HostLoadDrive = {
  readonly mount: string
  readonly freeBytes: number
  readonly totalBytes: number
  readonly usedByCodevalanche: boolean
  readonly level: HostLoadLevel
}

export type HostLoadHeavyRun = {
  readonly conversationId: string | null
  readonly runId: string | null
  readonly kind: HostLoadRunKind
  /** A name to show (the conversation's title or the agent's name), never an id. */
  readonly label: string
  /** Share of the whole machine, 0-100 (the scale of `cpu.usedPercent`). */
  readonly cpuPercent: number
  /** Private bytes of the run's process tree. */
  readonly memoryBytes: number
}

export type HostLoadSnapshot = {
  readonly v: 1
  readonly sampledAt: number
  readonly hostName: string
  readonly pressure: {
    readonly overall: HostLoadLevel
    readonly memory: HostLoadSignal
    readonly cpu: HostLoadSignal
    readonly disk: HostLoadSignal
    readonly io: HostLoadSignal
  }
  readonly cpu: { readonly usedPercent: number }
  readonly memory: { readonly availableBytes: number; readonly totalBytes: number; readonly commitPercent: number | null }
  readonly drives: readonly HostLoadDrive[]
  /** At most three, heaviest first. */
  readonly heaviest: readonly HostLoadHeavyRun[]
}

/** The Tauri event the shell emits each snapshot on. */
export const HOST_LOAD_EVENT = "codevalanche-desktop:host-load"
/** The shell's lease is 30 s; the page renews it well before. */
export const HOST_LOAD_RENEW_MS = 10_000

const LEVELS = new Set(["none", "elevated", "severe"])
const KINDS = new Set(["agent", "cli", "localModel", "other"])

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)
const isLevel = (value: unknown): value is HostLoadLevel => typeof value === "string" && LEVELS.has(value)
const isSignal = (value: unknown): value is HostLoadSignal =>
  isObject(value) && isLevel(value.level) && (value.since === null || isNumber(value.since))
const isTextOrNull = (value: unknown) => value === null || typeof value === "string"

/** A `HostLoadSnapshot` v1, or `null` for anything else. */
export function parseHostLoadSnapshot(value: unknown): HostLoadSnapshot | null {
  if (!isObject(value) || value.v !== 1 || !isNumber(value.sampledAt) || typeof value.hostName !== "string") return null
  const { pressure, cpu, memory, drives, heaviest } = value
  if (!isObject(pressure) || !isLevel(pressure.overall)) return null
  if (![pressure.memory, pressure.cpu, pressure.disk, pressure.io].every(isSignal)) return null
  if (!isObject(cpu) || !isNumber(cpu.usedPercent)) return null
  if (!isObject(memory) || !isNumber(memory.availableBytes) || !isNumber(memory.totalBytes)) return null
  if (!(memory.commitPercent === null || isNumber(memory.commitPercent))) return null
  if (!Array.isArray(drives) || !drives.every((d) =>
    isObject(d) && typeof d.mount === "string" && isNumber(d.freeBytes) && isNumber(d.totalBytes)
    && typeof d.usedByCodevalanche === "boolean" && isLevel(d.level))) return null
  if (!Array.isArray(heaviest) || heaviest.length > 3 || !heaviest.every((r) =>
    isObject(r) && isTextOrNull(r.conversationId) && isTextOrNull(r.runId) && typeof r.kind === "string" && KINDS.has(r.kind)
    && typeof r.label === "string" && isNumber(r.cpuPercent) && isNumber(r.memoryBytes))) return null
  return value as unknown as HostLoadSnapshot
}

/** `window.codevalancheDesktop.hostLoad` as the shell's bridge offers it. */
export type CodevalancheHostLoadBridge = {
  readonly watch: (watcherId?: string) => Promise<unknown>
  readonly unwatch: (watcherId: string) => Promise<unknown>
  readonly snapshot: () => Promise<unknown>
  readonly onSnapshot: (callback: (snapshot: unknown) => void) => () => void
}

/** The bridge in this page, or `null` outside the desktop app (nothing to show then). */
export function readCodevalancheHostLoadBridge(scope: unknown = globalThis): CodevalancheHostLoadBridge | null {
  const desktop = isObject(scope) && isObject((scope as { codevalancheDesktop?: unknown }).codevalancheDesktop)
    ? (scope as { codevalancheDesktop: Record<string, unknown> }).codevalancheDesktop
    : null
  const hostLoad = desktop && isObject(desktop.hostLoad) ? desktop.hostLoad : null
  if (!hostLoad || !["watch", "unwatch", "snapshot", "onSnapshot"].every((name) => typeof hostLoad[name] === "function")) return null
  return hostLoad as unknown as CodevalancheHostLoadBridge
}

/**
 * Watch the computer's load: every snapshot (the current one first, when the
 * shell has one) goes to `listener`. The returned function stops watching and
 * gives the lease back; once every watcher stops, the shell measures nothing.
 */
export function watchCodevalancheHostLoad(
  bridge: CodevalancheHostLoadBridge,
  listener: (snapshot: HostLoadSnapshot) => void,
  options: {
    readonly renewMs?: number
    /** The renderer's one timer for quiet reads, unless a test drives it. */
    readonly schedule?: typeof scheduleQuietStateRead
    /** The shell keeps its last sample even after its sampler stops. */
    readonly acceptCached?: (snapshot: HostLoadSnapshot) => boolean
  } = {},
): () => void {
  const schedule = options.schedule ?? scheduleQuietStateRead
  const renewMs = options.renewMs ?? HOST_LOAD_RENEW_MS
  let stopped = false
  let watcherId: string | null = null
  let pending = false
  let received = false
  const unsubscribe = bridge.onSnapshot(value => {
    const snapshot = parseHostLoadSnapshot(value)
    if (!snapshot || stopped) return
    received = true
    listener(snapshot)
  })
  async function lease() {
    if (pending || stopped) return
    pending = true
    const id = watcherId
    let answer: unknown
    try {
      answer = await bridge.watch(id ?? undefined)
    } catch {
      // Keep the existing lease ID so the next tick can retry the same watch.
      return
    } finally {
      pending = false
    }
    if (!isObject(answer) || answer.ok !== true || typeof answer.watcherId !== "string") return
    watcherId = answer.watcherId
    if (stopped) {
      void bridge.unwatch(answer.watcherId).catch(() => undefined)
      return
    }
    // A live event can reach the renderer before the initial IPC reply.
    if (id || received) return
    const snapshot = parseHostLoadSnapshot(answer.snapshot)
    if (snapshot && (!options.acceptCached || options.acceptCached(snapshot))) listener(snapshot)
  }
  // One renewal at a time: each one, when due, books the next.
  let cancelRenewal = () => {}
  const renewLater = () => {
    cancelRenewal = schedule(() => {
      if (stopped) return
      void lease()
      renewLater()
    }, renewMs)
  }
  void lease()
  renewLater()
  return () => {
    if (stopped) return
    stopped = true
    cancelRenewal()
    unsubscribe()
    if (watcherId) void bridge.unwatch(watcherId).catch(() => undefined)
  }
}
