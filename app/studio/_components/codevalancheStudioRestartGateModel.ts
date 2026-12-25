import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends at 35 s.
const requestRouteWithin = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)
/**
 * THE ONE QUESTION ASKED BEFORE CODEVALANCHE RESTARTS UNDER RUNNING WORK (L2-E).
 *
 * WHAT WAS MEASURED (installed app, lot L2, 2026-09-22):
 *
 *   1. "Install and restart" / "Restart to update" ended the app while agent
 *      runs were working, and nothing on the way to the installer looked at
 *      them: the dev channel's install spawns the silent installer and exits,
 *      and the signed path quiesces authorities, but neither reads what the
 *      Running panel shows. The person met the runs again only as
 *      "interrupted" after the new version came up.
 *   2. Help ▸ Restart Sidecar on a healthy service did nothing visible.
 *
 * WHAT THIS IS. The rule and the words for one shared confirmation, used by
 * every surface that can restart or hand off the app — the sidebar update
 * notice, the Settings ▸ About update card (which Help ▸ Check for Updates
 * opens), and the title bar's Help ▸ Restart Sidecar. The React side is
 * `useCodevalancheRestartGate.tsx`, which shows the question in the app's
 * existing `ConfirmDialog`.
 *
 * THE TRUTH IT READS is the Running route, the same server answer the Running
 * panel lists, read fresh at the click. It counts a run only when the server
 * vouches for it (`liveness: "live"`: a recent event or a live worker lease)
 * AND it is working or waiting for the person — exactly the rows the panel
 * offers Stop on (`canStopCodevalancheRunningWorkItem`). A stale row, an
 * interrupted one, or one already stopping loses nothing to a restart.
 *
 * WHAT IT DOES NOT DO. It does not defer an install until the runs finish:
 * the update-state owner only keeps the update answer and decides nothing, so
 * "Restart when they finish" would be a new watcher that installs on its own —
 * a new mechanism, deliberately not added here.
 *
 * Pure apart from the one read, whose `fetch` is injectable. Plain words only:
 * nothing technical reaches the person.
 */
import type { CodevalancheRunningWorkItem } from "@/lib/agent/codevalancheAgentRunningWork.ts"
import type {
  CodevalancheStudioLocaleKey,
  CodevalancheStudioMessage,
} from "@/lib/localization/codevalancheStudioLocalization"
import type { AgentMessageResponses } from "../../../lib/agent/codevalancheAgentMessage.generated.ts"
import { canStopCodevalancheRunningWorkItem } from "./codevalancheRunningWorkPresentation.ts"
import { agentMessageRoutes, type AgentMessageRequests } from "../../../lib/generated/contracts/agent-message/index.ts"

/** The Running route. The same answer the Running panel lists. */
export const CODEVALANCHE_RESTART_GATE_RUNNING_ROUTE = agentMessageRoutes["runs.running"].path

/**
 * How long the click may wait for that answer. The route has been measured at
 * about 1.5 s on the reference profile; past this the answer is "unknown", and
 * unknown is asked about rather than treated as nothing running.
 */
const CODEVALANCHE_RESTART_GATE_READ_TIMEOUT_MS = 8_000

/**
 * Lot E — E5 (Q87): quitting waits at most this long for that answer. The
 * shell holds the window's close while it waits, so the wait is short; past it
 * the answer is "unknown", and the person is asked ("could not check…").
 */
export const CODEVALANCHE_QUIT_GATE_READ_TIMEOUT_MS = 3_000

/** What the person is about to do. */
export type CodevalancheRestartGateReason =
  /** Install and restart / Restart to update. No going back (owner, 11 Oct 2026: no revert anywhere). */
  | "install"
  /** Open installer: the installer closes the app to replace it. */
  | "open-installer"
  /** Help ▸ Restart Sidecar on a service that is running normally. */
  | "service"
  /**
   * Lot E — E5 (Q87): File ▸ Exit, the ✕, Alt+F4 or the taskbar's Close
   * window, held by the shell (`desktop/src-tauri/src/window/close_gate.rs`).
   */
  | "quit"

export type CodevalancheRestartRunningWork =
  | { readonly known: true; readonly count: number }
  | { readonly known: false }

/**
 * The question, kept SEMANTIC until it is drawn (round 2): every string is a
 * Studio locale key with its values, so all 17 languages say it and the
 * number of tasks reaches each of them through its own plural rules. The body
 * is a list of sentences, joined with a space when shown.
 */
export type CodevalancheRestartConfirmationCopy = {
  readonly title: CodevalancheStudioMessage
  readonly body: readonly CodevalancheStudioMessage[]
  readonly confirmLabel: CodevalancheStudioMessage
  readonly cancelLabel: CodevalancheStudioMessage
  /** Something is (or may be) stopped by saying yes: the confirm button says so. */
  readonly destructive: boolean
}

/** Every Studio key the gate speaks with (plus the existing `studio.core.openInstaller`). */
export const CODEVALANCHE_RESTART_GATE_LOCALE_KEYS = [
  "studio.restart.restartNow",
  "studio.restart.notNow",
  "studio.restart.updateTitle",
  "studio.restart.installerTitle",
  "studio.restart.serviceTitle",
  "studio.restart.serviceHealthy",
  "studio.restart.tasksStopAfterUpdate",
  "studio.restart.tasksStopAfterwards",
  "studio.restart.tasksStopWithInstaller",
  "studio.restart.unknownAfterUpdate",
  "studio.restart.unknownAfterwards",
  "studio.restart.unknownWithInstaller",
  "studio.restart.refusedTasksFinishing",
  "studio.restart.refusedCheckUnavailable",
  "studio.restart.refusedAlreadyInstalling",
  "studio.restart.refusedInstalledAppOnly",
  "studio.restart.refusedUpdate",
  "studio.restart.refusedInstaller",
  // Lot E — E5 (Q87): quitting with tasks running (plus the existing `studio.core.cancel`).
  "studio.restart.quitTitle",
  "studio.restart.quitNow",
  "studio.restart.tasksStopOnQuit",
  "studio.restart.unknownOnQuit",
] as const satisfies readonly CodevalancheStudioLocaleKey[]

type CodevalancheRestartGateLocaleKey = (typeof CODEVALANCHE_RESTART_GATE_LOCALE_KEYS)[number]

function say(
  key: CodevalancheRestartGateLocaleKey | "studio.core.openInstaller" | "studio.core.cancel",
  count?: number,
): CodevalancheStudioMessage {
  return count === undefined ? { key } : { key, values: { count } }
}

/**
 * `clear`: nothing to stop, nobody was asked — the restart goes ahead exactly as
 * it did before this gate existed. `confirmed` / `declined`: the person's answer.
 */
export type CodevalancheRestartGateVerdict = "clear" | "confirmed" | "declined"

/** A run a restart would stop: vouched for by the server, and working or waiting for the person. */
function isCodevalancheRunARestartWouldStop(item: CodevalancheRunningWorkItem): boolean {
  return item.liveness === "live" && canStopCodevalancheRunningWorkItem(item)
}

export function countCodevalancheRunsARestartWouldStop(
  items: readonly CodevalancheRunningWorkItem[],
): number {
  return items.filter((item) => item !== null && typeof item === "object" && isCodevalancheRunARestartWouldStop(item)).length
}

/**
 * One fresh read of the Running route.
 *
 * Never a revalidation: a `304` has no rows to count, so no validator is sent.
 * Anything that is not a readable list — a failed request, `ok: false`, a
 * body that is not JSON, a timeout — is `{ known: false }`, which is asked
 * about. It is never read as "nothing running".
 */
export async function readCodevalancheRunsARestartWouldStop(input: {
  fetchImpl?: typeof fetch
  timeoutMs?: number
} = {}): Promise<CodevalancheRestartRunningWork> {
  const fetchImpl = input.fetchImpl ?? requestRouteWithin
  if (typeof fetchImpl !== "function") return { known: false }
  const controller = typeof AbortController === "function" ? new AbortController() : null
  const timer = controller
    ? setTimeout(() => controller.abort(), input.timeoutMs ?? CODEVALANCHE_RESTART_GATE_READ_TIMEOUT_MS)
    : null
  try {
    const response = await fetchImpl(CODEVALANCHE_RESTART_GATE_RUNNING_ROUTE, {
      cache: "no-store",
      ...(controller ? { signal: controller.signal } : {}),
    })
    if (!response.ok) return { known: false }
    const payload = await response.json() as { ok?: unknown; runs?: unknown } | null
    if (!payload || payload.ok === false || !Array.isArray(payload.runs)) return { known: false }
    return { known: true, count: countCodevalancheRunsARestartWouldStop(payload.runs as CodevalancheRunningWorkItem[]) }
  } catch {
    return { known: false }
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

/**
 * The words of the question, or `null` when there is nothing to ask.
 *
 * An update-type restart with nothing running asks nothing: that is the
 * "behavior unchanged" half of the rule. The healthy-service restart is always
 * asked about — the person chose a row whose honest answer is "it is running
 * normally", and they decide whether to restart it anyway.
 *
 * Keys, not English: the sentences live in the 17 Studio bundles, and a count
 * travels as `{count}` so each language agrees with the number its own way.
 */
export function buildCodevalancheRestartConfirmationCopy(
  reason: CodevalancheRestartGateReason,
  work: CodevalancheRestartRunningWork,
): CodevalancheRestartConfirmationCopy | null {
  const count = work.known ? work.count : null
  const cancelLabel = say("studio.restart.notNow")
  const restartNow = say("studio.restart.restartNow")
  if (reason === "service") {
    const tail = count === null
      ? [say("studio.restart.unknownAfterwards")]
      : count > 0
        ? [say("studio.restart.tasksStopAfterwards", count)]
        : []
    return {
      title: say("studio.restart.serviceTitle"),
      body: [say("studio.restart.serviceHealthy"), ...tail],
      confirmLabel: restartNow,
      cancelLabel,
      destructive: count === null || count > 0,
    }
  }
  if (count === 0) return null
  // Lot E — E5 (Q87): the same question when the person quits: Quit / Cancel.
  if (reason === "quit") {
    return {
      title: say("studio.restart.quitTitle"),
      body: [count === null ? say("studio.restart.unknownOnQuit") : say("studio.restart.tasksStopOnQuit", count)],
      confirmLabel: say("studio.restart.quitNow"),
      cancelLabel: say("studio.core.cancel"),
      destructive: true,
    }
  }
  if (reason === "open-installer") {
    return {
      title: say("studio.restart.installerTitle"),
      body: [count === null ? say("studio.restart.unknownWithInstaller") : say("studio.restart.tasksStopWithInstaller", count)],
      confirmLabel: say("studio.core.openInstaller"),
      cancelLabel,
      destructive: true,
    }
  }
  return {
    title: say("studio.restart.updateTitle"),
    body: [count === null ? say("studio.restart.unknownAfterUpdate") : say("studio.restart.tasksStopAfterUpdate", count)],
    confirmLabel: restartNow,
    cancelLabel,
    destructive: true,
  }
}

/** What the person asked for when a restart was refused. */
export type CodevalancheRestartOperation = "install" | "open-installer"

/**
 * A refused restart, said as a plain sentence (round 2).
 *
 * The shell and the bridge answer a refusal with a code — for example
 * `update_backend_drain_incomplete`, which used to be printed into the notice
 * as "The exact staged installer was not opened (update_backend_drain_incomplete)".
 * No code reaches the person any more: the few whose meaning the person can
 * act on get their own sentence, and everything else is the operation's own
 * "nothing was changed, try again" sentence. The code itself stays in the
 * shell's update audit, where support reads it.
 */
export function describeCodevalancheRestartRefusal(
  error: string,
  operation: CodevalancheRestartOperation,
): CodevalancheStudioMessage {
  switch (error) {
    case "update_backend_drain_incomplete":
      return say("studio.restart.refusedTasksFinishing")
    case "update_activity_unavailable":
      return say("studio.restart.refusedCheckUnavailable")
    case "update_restart_quiescing":
      return say("studio.restart.refusedAlreadyInstalling")
    case "update_handoff_not_packaged":
    case "staged_installer_bridge_unavailable":
      return say("studio.restart.refusedInstalledAppOnly")
    default:
      return say(
        operation === "open-installer" ? "studio.restart.refusedInstaller" : "studio.restart.refusedUpdate",
      )
  }
}

/**
 * The gate, without React: read, decide, ask, answer.
 *
 * `ask` shows the question and resolves with the person's answer (`true` for
 * the confirm button). It is never called when there is nothing to ask.
 */
export async function runCodevalancheRestartGate(input: {
  reason: CodevalancheRestartGateReason
  read: () => Promise<CodevalancheRestartRunningWork>
  ask: (copy: CodevalancheRestartConfirmationCopy) => Promise<boolean>
}): Promise<CodevalancheRestartGateVerdict> {
  let work: CodevalancheRestartRunningWork
  try {
    work = await input.read()
  } catch {
    work = { known: false }
  }
  const copy = buildCodevalancheRestartConfirmationCopy(input.reason, work)
  if (!copy) return "clear"
  return (await input.ask(copy)) ? "confirmed" : "declined"
}

/**
 * The sidecar route where a confirmed restart is recorded before the shell is
 * asked for it (H104). See `app/api/codevalanche-desktop/agent/restart-intent/route.ts`.
 */
export const CODEVALANCHE_RESTART_INTENT_ROUTE = agentMessageRoutes["runs.restartIntent"].path

/**
 * How long the record may hold up the restart the person asked for. The
 * sidecar answers it from memory; a sidecar that cannot answer in this time is
 * not one whose runs can be told apart any more, and the restart goes ahead.
 */
const CODEVALANCHE_RESTART_INTENT_RECORD_TIMEOUT_MS = 3_000

/** What a confirmed restart does to the runs: an update or Restart Sidecar. */
export type CodevalancheRestartIntentReason = "update" | "service"

/**
 * H104 — A RUN THE PERSON AGREED TO INTERRUPT IS INTERRUPTED, NOT FAILED.
 *
 * Measured on 0.2.7793 (23 Sep): Help ▸ Check for Updates ▸ Restart to update,
 * the gate said "1 task is still running. Restarting now stops it; you can
 * pick it up again after the update.", the person chose Restart now — and the
 * run came back as "The run failed: The Claude CLI ended the run without
 * explaining why... check the CLI is signed in". The shutdown had ended the
 * harness while the sidecar was still alive to hear it, and the sidecar had no
 * way to know the person had chosen that.
 *
 * So, exactly as a Stop is recorded before the abort (lane H), the person's
 * "Restart now" is recorded with the sidecar BEFORE the shell is asked to
 * restart, and taken back if the restart does not happen (the shell refused
 * it, or asked again because the running work changed). A restart that does
 * happen takes the record down with the process. Only a `confirmed` verdict
 * records anything: with nothing running there is nothing to interrupt.
 *
 * `refused(answer)` says whether the answer means the restart did NOT happen.
 * A record that cannot be made never blocks the restart.
 */
export async function runCodevalancheRestartWithIntent<T>(input: {
  verdict: CodevalancheRestartGateVerdict
  kind: CodevalancheRestartIntentReason
  restart: () => Promise<T>
  refused: (answer: T) => boolean
  record?: (reason: CodevalancheRestartIntentReason) => Promise<boolean>
  withdraw?: () => Promise<void>
}): Promise<T> {
  const record = input.record ?? ((reason) => recordCodevalancheRestartIntent({ reason }))
  const withdraw = input.withdraw ?? (() => withdrawCodevalancheRestartIntent())
  const recorded = input.verdict === "confirmed" ? await record(input.kind).catch(() => false) : false
  let answer: T
  try {
    answer = await input.restart()
  } catch (error) {
    if (recorded) await withdraw().catch(() => undefined)
    throw error
  }
  if (recorded && input.refused(answer)) await withdraw().catch(() => undefined)
  return answer
}

export async function recordCodevalancheRestartIntent(input: {
  reason: CodevalancheRestartIntentReason
  fetchImpl?: typeof fetch
}): Promise<boolean> {
  const fetchImpl = input.fetchImpl ?? requestRouteWithin
  if (typeof fetchImpl !== "function") return false
  try {
    const response = await fetchImpl(CODEVALANCHE_RESTART_INTENT_ROUTE, {
      method: agentMessageRoutes["runs.restartIntent"].method,
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: input.reason } satisfies AgentMessageRequests["runs.restartIntent"]),
      ...(typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? { signal: AbortSignal.timeout(CODEVALANCHE_RESTART_INTENT_RECORD_TIMEOUT_MS) }
        : {}),
    })
    if (!response.ok) return false
    const payload = await response.json().catch(() => null) as AgentMessageResponses["runs.restartIntent"] | null
    return payload?.ok === true
  } catch {
    return false
  }
}

export async function withdrawCodevalancheRestartIntent(input: { fetchImpl?: typeof fetch } = {}): Promise<void> {
  const fetchImpl = input.fetchImpl ?? requestRouteWithin
  if (typeof fetchImpl !== "function") return
  try {
    await fetchImpl(agentMessageRoutes["runs.restartIntent.withdraw"].path, {
      method: agentMessageRoutes["runs.restartIntent.withdraw"].method,
      cache: "no-store",
      ...(typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? { signal: AbortSignal.timeout(CODEVALANCHE_RESTART_INTENT_RECORD_TIMEOUT_MS) }
        : {}),
    })
  } catch {
    // A record that could not be withdrawn lapses on its own on the sidecar.
  }
}

/** What the title bar does after the shell answered Help ▸ Restart Sidecar. */
export type CodevalancheSidecarRestartFollowUp =
  | { readonly kind: "ask"; readonly confirmation: string }
  | { readonly kind: "done" }

/**
 * `ask` only when the shell said the service is running normally AND handed
 * back the one-time ticket that lets the person's "Restart now" restart it.
 * Everything else — a recovery that was accepted, a service already coming
 * back, a refusal, a malformed answer — needs nothing from the person.
 */
export function resolveCodevalancheSidecarRestartAnswer(answer: unknown): CodevalancheSidecarRestartFollowUp {
  if (!answer || typeof answer !== "object") return { kind: "done" }
  const record = answer as { ok?: unknown; outcome?: unknown; confirmation?: unknown }
  if (
    record.ok === true
    && record.outcome === "already-running"
    && typeof record.confirmation === "string"
    && /^[a-f0-9]{32}$/u.test(record.confirmation)
  ) {
    return { kind: "ask", confirmation: record.confirmation }
  }
  return { kind: "done" }
}

/**
 * Whether the shell took the confirmed Restart Sidecar (`accepted`): the
 * service is going down, and the record of the person's restart stays. Any
 * other answer — a refusal, a malformed answer — means it did not restart.
 */
export function isCodevalancheSidecarRestartAccepted(answer: unknown): boolean {
  if (!answer || typeof answer !== "object") return false
  const record = answer as { ok?: unknown; outcome?: unknown }
  return record.ok === true && record.outcome === "accepted"
}
