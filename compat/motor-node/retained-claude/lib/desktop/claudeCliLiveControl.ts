import { randomUUID } from "node:crypto"

import { isClaudeCliRunInitializeResponse } from "./claudeCliLiveTaskStop.ts"
import { reportLegacyClaudeFailure } from "./legacyClaudeDiagnostics.ts"

/**
 * A setting changed while a Claude Code turn works (owner, 11 and 14 Oct 2026)
 * reaches the RUNNING process as Claude Code's own control request, on the
 * stdin the run already writes stream-json to. It is reported applied only
 * once Claude Code ANSWERS success; the turn is never stopped, restarted or
 * forked, and the composer keeps the selection for the next run either way.
 *
 * THE ANSWER — read in the Claude Code 2.1.296 binary that
 * `resolveCodevalancheDesktopClaudeCliExecutable` launches (14 Oct 2026): the
 * stream-json control loop answers `set_permission_mode` and an
 * `apply_flag_settings` that carries no model, agent or fast-mode key at once,
 * `it(D, …)` on success and `$e(D, error)` on a refusal, i.e.
 * `{type:"control_response", response:{subtype:"success"|"error", request_id, …}}`
 * (the same envelope `claudeCliLiveTaskStop.ts` measured for `stop_task`). The
 * run's stream reader hands every such answer here first
 * (`isClaudeCliRunOwnControlAnswer`), so it is never read as model output. No
 * answer within the timeout is not reported applied: the next run carries the
 * setting. That result does not prove the native setting stayed unchanged.
 *
 * Keyed by run id on `globalThis`, like the live-input registry: a second
 * module generation (another Next chunk) must see the same children and waits.
 */
export type ClaudeCliLiveControlRequest =
  | { readonly subtype: "set_permission_mode"; readonly mode: string }
  | { readonly subtype: "apply_flag_settings"; readonly settings: { readonly effortLevel: string | null } }

export type ClaudeCliLiveControlChild = {
  /** Writes one stdin line; false when the child can no longer take one. */
  readonly write: (line: string, control?: Readonly<{ requestId: string; request: ClaudeCliLiveControlRequest }>) => boolean
  /** The run's route takes an effort (`--effort`): subscription and API key; gateways and local engines take none. */
  readonly acceptsEffort: boolean
  /** Claude Code answered success: the running process now runs with `request`. */
  readonly confirmed?: (request: ClaudeCliLiveControlRequest) => void
  /** Private lifecycle metadata; every written request settles, including missing answers. */
  readonly settled?: (control: Readonly<{ requestId: string; request: ClaudeCliLiveControlRequest }>, result: ClaudeCliLiveControlResult) => void
}

type ClaudeCliLiveControlFailure = "run_not_live" | "stdin_closed" | "refused" | "no_answer"

export type ClaudeCliLiveControlResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: ClaudeCliLiveControlFailure }

/** Claude Code answers both requests synchronously; this only bounds a child that stopped reading. */
const CLAUDE_CLI_LIVE_CONTROL_ANSWER_TIMEOUT_MS = 5_000

/**
 * THE SESSION'S TITLE, ASKED OF CLAUDE CODE ITSELF (owner, 14 Oct 2026: short
 * real titles, like Claude desktop gives).
 *
 * EVIDENCED in the Claude Code 2.1.296 binary (read as bytes, never run, 14 Oct
 * 2026): the stream-json control loop handles `generate_session_title`
 * `{ description: string, persist?: boolean }` IN THE BACKGROUND (it is one of
 * the three subtypes answered without holding the loop), and answers
 * `{type:"control_response", response:{subtype:"success", request_id,
 * response:{title: string | null}}}`. With `persist: true` it answers the
 * session's own title: the one Claude Code already started generating from the
 * first human message of a fresh session (the same title its `/resume` list and
 * its `system/session_title_changed` frame show), awaited when still in
 * flight, generated now when there is none. So asking costs no second model
 * call. A host without session titles answers `subtype:"error"`
 * ("Unsupported control request subtype"), an older CLI may not answer: both
 * are "no title", and the conversation keeps the title it has.
 */
type ClaudeCliSessionTitleRequest = {
  readonly subtype: "generate_session_title"
  readonly description: string
  readonly persist: true
}

/**
 * STOP AND REDIRECT on a CLI without `priority:"now"`: Claude Code's own
 * `interrupt` control request, the one its terminal sends on Esc. Answered
 * `{still_queued:[...]}` (interrupt_receipt_v1, 2.1.205+) before the aborted
 * turn's result; a message already queued runs right after it (measured
 * against Claude Code 2.1.310, 26 Oct 2026).
 */
type ClaudeCliRedirectInterruptRequest = { readonly subtype: "interrupt" }

type ClaudeCliControlAnswer =
  | { readonly ok: true; readonly response: unknown }
  | { readonly ok: false; readonly error: ClaudeCliLiveControlFailure }

type Entry = { readonly child: ClaudeCliLiveControlChild; readonly token: object }
type Waiter = { readonly token: object; readonly settle: (success: boolean | null, response?: unknown) => void }

const CHILDREN_KEY = Symbol.for("codevalanche.desktop.claudeCli.liveControls.v1")
const ANSWERS_KEY = Symbol.for("codevalanche.desktop.claudeCli.liveControlAnswers.v1")

type LiveControlGlobal = typeof globalThis & {
  [CHILDREN_KEY]?: Map<string, Entry>
  [ANSWERS_KEY]?: Map<string, Waiter>
}

function children(): Map<string, Entry> {
  const root = globalThis as LiveControlGlobal
  root[CHILDREN_KEY] ??= new Map()
  return root[CHILDREN_KEY]
}

function answers(): Map<string, Waiter> {
  const root = globalThis as LiveControlGlobal
  root[ANSWERS_KEY] ??= new Map()
  return root[ANSWERS_KEY]
}

/**
 * Registers the running child of `runId`. The cleanup cannot remove a later
 * owner of the same run, and a request still waiting on this child counts as
 * unanswered (`no_answer`) once the child is gone or parked.
 */
export function registerClaudeCliLiveControl(runId: string, child: ClaudeCliLiveControlChild): () => void {
  const token = {}
  children().set(runId, { child, token })
  return () => {
    if (children().get(runId)?.token === token) children().delete(runId)
    for (const waiter of [...answers().values()]) if (waiter.token === token) waiter.settle(null)
  }
}

export function formatClaudeCliLiveControlLine(
  request: ClaudeCliLiveControlRequest,
  requestId = `codevalanche_${request.subtype}_${randomUUID()}`,
): string {
  return `${JSON.stringify({ type: "control_request", request_id: requestId, request })}\n`
}

/** Writes `request` to the running child of `runId` and waits for Claude Code's own answer. */
export function sendClaudeCliLiveControl(input: {
  runId: string
  request: ClaudeCliLiveControlRequest
  timeoutMs?: number
}): Promise<ClaudeCliLiveControlResult> {
  return sendClaudeCliControlRequest({
    runId: input.runId,
    request: input.request,
    timeoutMs: input.timeoutMs ?? CLAUDE_CLI_LIVE_CONTROL_ANSWER_TIMEOUT_MS,
    confirmed: (child) => child.confirmed?.(input.request),
  }).then((answer): ClaudeCliLiveControlResult => (answer.ok ? { ok: true } : answer))
}

/** Interrupts the running turn of `runId` for a redirect; ok once Claude Code answered success. */
export function interruptClaudeCliLiveTurn(input: { runId: string; timeoutMs?: number }): Promise<ClaudeCliLiveControlResult> {
  return sendClaudeCliControlRequest({
    runId: input.runId,
    request: { subtype: "interrupt" },
    timeoutMs: input.timeoutMs ?? CLAUDE_CLI_LIVE_CONTROL_ANSWER_TIMEOUT_MS,
    unrefTimer: true,
  }).then((answer): ClaudeCliLiveControlResult => (answer.ok ? { ok: true } : answer))
}

function sendClaudeCliControlRequest(input: {
  runId: string
  request: ClaudeCliLiveControlRequest | ClaudeCliSessionTitleRequest | ClaudeCliRedirectInterruptRequest
  timeoutMs: number
  /** Claude Code answered success: told to the child that was asked. */
  confirmed?: (child: ClaudeCliLiveControlChild) => void
  unrefTimer?: boolean
}): Promise<ClaudeCliControlAnswer> {
  const entry = children().get(input.runId)
  if (!entry) return Promise.resolve({ ok: false, error: "run_not_live" })
  const requestId = `codevalanche_${input.request.subtype === "interrupt" ? "redirect_interrupt" : input.request.subtype}_${randomUUID()}`
  const control = input.request.subtype === "generate_session_title" || input.request.subtype === "interrupt" ? undefined : { requestId, request: input.request }
  return new Promise<ClaudeCliControlAnswer>((resolve) => {
    let open = true
    let timer: ReturnType<typeof setTimeout> | undefined
    // The id is this call's own (a fresh UUID), so its waiter is removed by id.
    const close = (result: ClaudeCliControlAnswer) => {
      if (!open) return false
      open = false
      clearTimeout(timer)
      answers().delete(requestId)
      if (control) {
        try { entry.child.settled?.(control, result.ok ? { ok: true } : result) } catch {
          // Metadata failure cannot change native transport results.
          reportLegacyClaudeFailure("live-control-settled-callback")
        }
      }
      resolve(result)
      return true
    }
    answers().set(requestId, {
      token: entry.token,
      settle: (success, response) => {
        if (close(success === true ? { ok: true, response } : { ok: false, error: success === false ? "refused" : "no_answer" }) && success === true) {
          input.confirmed?.(entry.child)
        }
      },
    })
    timer = setTimeout(() => close({ ok: false, error: "no_answer" }), input.timeoutMs)
    if (input.unrefTimer) timer.unref?.()
    let written = false
    try {
      written = entry.child.write(`${JSON.stringify({ type: "control_request", request_id: requestId, request: input.request })}\n`, control)
    } catch {
      written = false
    }
    if (!written) close({ ok: false, error: "stdin_closed" })
  })
}

function readControlAnswer(frame: Readonly<Record<string, unknown>>): { readonly requestId: string; readonly subtype: unknown; readonly payload: unknown } | null {
  if (frame.type !== "control_response") return null
  const response = frame.response
  if (typeof response !== "object" || response === null) return null
  const { request_id: requestId, subtype, response: payload } = response as { request_id?: unknown; subtype?: unknown; response?: unknown }
  return typeof requestId === "string" ? { requestId, subtype, payload } : null
}

/** Claude Code's answer to a live request this module is waiting on: settled here, true when it was one. */
export function settleClaudeCliLiveControlAnswer(frame: Readonly<Record<string, unknown>>): boolean {
  const answer = readControlAnswer(frame)
  const waiter = answer ? answers().get(answer.requestId) : undefined
  if (!answer || !waiter) return false
  waiter.settle(answer.subtype === "success", answer.payload)
  return true
}

const LIVE_CONTROL_REQUEST_ID_PREFIXES = ["codevalanche_set_permission_mode_", "codevalanche_apply_flag_settings_", "codevalanche_generate_session_title_", "codevalanche_redirect_interrupt_"] as const

/**
 * The answer to one of the run's OWN control requests (its `initialize`, or a
 * setting changed while it works, even one answered after its wait ended):
 * never model output, never journaled, never read as an unbound stream frame.
 */
export function isClaudeCliRunOwnControlAnswer(frame: Readonly<Record<string, unknown>>): boolean {
  if (settleClaudeCliLiveControlAnswer(frame) || isClaudeCliRunInitializeResponse(frame)) return true
  const requestId = readControlAnswer(frame)?.requestId
  return requestId !== undefined && LIVE_CONTROL_REQUEST_ID_PREFIXES.some((prefix) => requestId.startsWith(prefix))
}
