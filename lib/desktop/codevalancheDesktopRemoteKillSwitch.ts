import { getEnvironment } from '../config/environment.ts'
import { readFileSync } from "node:fs"
import { writeFileAtomicDurableSync } from "../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"
import { createLogger } from "../observability/logger.ts"

import {
  CODEVALANCHE_REMOTE_FEATURE_IDS,
  isCodevalancheRemoteFeatureId,
  type CodevalancheRemoteFeatureId,
} from "./codevalancheRemoteFeatureRegistry.ts"

export {
  CODEVALANCHE_REMOTE_FEATURES,
  CODEVALANCHE_REMOTE_FEATURE_IDS,
  isCodevalancheRemoteFeatureId,
  type CodevalancheRemoteFeatureId,
} from "./codevalancheRemoteFeatureRegistry.ts"

/**
 * UPF 1.3: a remote kill switch for risky features, carried in the update feed
 * the app already reads (the ONE feed read, `fetchCodevalancheDesktopUpdateFeedDocument`).
 *
 * The feed may carry
 *
 *     "remoteFeatures": { "computerUse": "disabled" | "enabled", "issuedAt": "<ISO-8601>" }
 *
 * W6-K1 generalizes it per feature: any id of `CODEVALANCHE_REMOTE_FEATURES`
 * (./codevalancheRemoteFeatureRegistry.ts) may appear next to `computerUse`
 * with the same two values; unknown ids are ignored; a feature the statement
 * does not name keeps its last state. Callers ask
 * `isCodevalancheFeatureRemotelyDisabled(id)` and listen with
 * `subscribeCodevalancheFeatureRemoteState(id, listener)`; the desktop shell
 * (Rust) reads the same persisted file.
 *
 * The switch moves only on a feed whose signature VERIFIED. Everything else
 * — unsigned, tampered, unreachable, malformed, a feed that says nothing, or a
 * statement older than the one already applied — keeps the last known state.
 * Nothing here ever turns Computer Use on silently: "enabled" only lifts a
 * remote "disabled", and the Settings switch still decides on top of it.
 *
 * The last applied statement is kept on disk, so an app restarted offline
 * stays switched off. A state file that exists but cannot be read keeps
 * Computer Use "off" (fail closed) and the other features on; a missing one
 * means no remote statement was ever received.
 *
 * Signature verification is NOT reimplemented here: the observer takes the
 * result of the update feed's own verifier (`{ ok: true, body } | { ok: false, code }`,
 * the shape of `verifyCodevalancheDesktopUpdateFeedSignature`, WP S2).
 */

type CodevalancheDesktopRemoteFeatureEntry = Readonly<{
  disabled: boolean
  /** The `issuedAt` of the statement that set this feature (ms since epoch). */
  issuedAtMs: number | null
}>

type CodevalancheDesktopRemoteKillSwitchState = Readonly<{
  /** Same as `features.computerUse.disabled`; kept for existing callers. */
  computerUseDisabled: boolean
  /** Where the current state came from. */
  source: "default" | "persisted" | "persisted_unreadable" | "feed"
  /** The newest `issuedAt` applied to any feature (ms since epoch), null when none. */
  issuedAtMs: number | null
  /** W6-K1: every known feature a verified statement has named, by id. */
  features: Readonly<Partial<Record<CodevalancheRemoteFeatureId, CodevalancheDesktopRemoteFeatureEntry>>>
}>

export type CodevalancheDesktopVerifiedFeed =
  | Readonly<{ ok: true; body: Readonly<Record<string, unknown>> }>
  | Readonly<{ ok: false; code: string }>

export type CodevalancheDesktopRemoteKillSwitchObservation = Readonly<{
  /** True when at least one feature flipped between on and off. */
  changed: boolean
  outcome:
    | "applied"
    | "unverified"
    | "absent"
    | "malformed"
    | "stale"
    | "unchanged"
}>

export type CodevalancheDesktopRemoteKillSwitchStore = Readonly<{
  read: () => CodevalancheDesktopRemoteKillSwitchState
  observe: (feed: CodevalancheDesktopVerifiedFeed) => CodevalancheDesktopRemoteKillSwitchObservation
  subscribe: (listener: (state: CodevalancheDesktopRemoteKillSwitchState) => void) => () => void
}>

// The schema name stays @1 on purpose: the extra `features` field is ignored by
// installed 0.2.9426 builds, so a rollback to one of them still reads the file
// (a new schema name would read as "unreadable" there and turn Computer Use off).
const STATE_SCHEMA = "codevalanche.remote-kill-switch@1"
const logger = createLogger("desktop.remote-kill-switch")

function makeState(
  features: CodevalancheDesktopRemoteKillSwitchState["features"],
  source: CodevalancheDesktopRemoteKillSwitchState["source"],
): CodevalancheDesktopRemoteKillSwitchState {
  let issuedAtMs: number | null = null
  for (const entry of Object.values(features)) {
    if (entry?.issuedAtMs != null && (issuedAtMs === null || entry.issuedAtMs > issuedAtMs)) issuedAtMs = entry.issuedAtMs
  }
  return Object.freeze({
    computerUseDisabled: features.computerUse?.disabled === true,
    source,
    issuedAtMs,
    features: Object.freeze({ ...features }),
  })
}

const DEFAULT_STATE = makeState({}, "default")

/**
 * A state file that exists but cannot be read keeps Computer Use off (fail
 * closed, as since UPF 1.3). The other features stay on: switching off the
 * tray, deep links or caches because a local file is damaged would be a
 * barrier no one asked for; the next verified feed restores the real state.
 */
const UNREADABLE_STATE = makeState({ computerUse: { disabled: true, issuedAtMs: null } }, "persisted_unreadable")

function readPersistedFeatures(value: unknown): Partial<Record<CodevalancheRemoteFeatureId, CodevalancheDesktopRemoteFeatureEntry>> | null {
  if (value === undefined) return {}
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const features: Partial<Record<CodevalancheRemoteFeatureId, CodevalancheDesktopRemoteFeatureEntry>> = {}
  for (const [id, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!isCodevalancheRemoteFeatureId(id)) continue
    const record = entry as Record<string, unknown> | null
    // W6-K1 review MINOR 3: a damaged entry is skipped (that feature reads as
    // never named, so on until the next verified feed), exactly as the desktop
    // shell's reader (desktop/src-tauri/src/remote_features.rs) treats it.
    // Computer Use is unaffected: the top-level computerUseDisabled decides it.
    if (!record || typeof record !== "object" || typeof record.disabled !== "boolean"
      || !(record.issuedAtMs === null || Number.isSafeInteger(record.issuedAtMs))) continue
    features[id] = { disabled: record.disabled, issuedAtMs: record.issuedAtMs as number | null }
  }
  return features
}

function loadPersisted(filePath: string | null): CodevalancheDesktopRemoteKillSwitchState {
  if (!filePath) return DEFAULT_STATE
  let text: string
  try {
    text = readFileSync(/*turbopackIgnore: true*/ filePath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return DEFAULT_STATE
    return UNREADABLE_STATE
  }
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    if (parsed?.schema !== STATE_SCHEMA || typeof parsed.computerUseDisabled !== "boolean"
      || !(parsed.issuedAtMs === null || Number.isSafeInteger(parsed.issuedAtMs))) {
      throw new Error("remote_kill_switch_state_invalid")
    }
    const features = readPersistedFeatures(parsed.features)
    if (!features) throw new Error("remote_kill_switch_state_invalid")
    // A file written by a build before W6-K1 has only the Computer Use fields.
    // The top-level field is authoritative for Computer Use either way: an
    // older build that rewrote the file after a rollback updated only it.
    if (!features.computerUse || features.computerUse.disabled !== parsed.computerUseDisabled) {
      features.computerUse = { disabled: parsed.computerUseDisabled, issuedAtMs: parsed.issuedAtMs as number | null }
    }
    return makeState(features, "persisted")
  } catch {
    return UNREADABLE_STATE
  }
}

function persist(filePath: string | null, state: CodevalancheDesktopRemoteKillSwitchState): void {
  if (!filePath) return
  try {
    writeFileAtomicDurableSync(/*turbopackIgnore: true*/ filePath, `${JSON.stringify({
      schema: STATE_SCHEMA,
      computerUseDisabled: state.computerUseDisabled,
      issuedAtMs: state.features.computerUse?.issuedAtMs ?? null,
      features: state.features,
    })}\n`)
  } catch {
    // The in-memory state is already applied. A failed "enabled" leaves the
    // previous, more restrictive file; a failed "disabled" (disk full) means an
    // offline restart starts on until the next feed read, so it is never silent.
    try {
      logger.warn({
        code: "remote_kill_switch_persist_failed",
        computerUseDisabled: state.computerUseDisabled,
        disabledFeatures: disabledFeatureIds(state),
      }, "Remote feature state could not be persisted")
    } catch { /* A diagnostic sink is not the switch. */ }
  }
}

function disabledFeatureIds(state: CodevalancheDesktopRemoteKillSwitchState): CodevalancheRemoteFeatureId[] {
  return CODEVALANCHE_REMOTE_FEATURE_IDS.filter((id) => state.features[id]?.disabled === true)
}

/**
 * Wire format (inside the SIGNED feed body):
 *
 *     "remoteFeatures": { "<featureId>": "disabled" | "enabled", ..., "issuedAt": "<ISO-8601>" }
 *
 * `computerUse` is the field installed 0.2.9426 builds read; every other id in
 * `CODEVALANCHE_REMOTE_FEATURES` is read the same way by newer builds. Ids this
 * build does not know are ignored whatever their value, and so is a known id
 * whose value is neither "disabled" nor "enabled". A feature the statement
 * does not name keeps its last state: lifting a switch is an explicit "enabled".
 */
function readStatement(body: Readonly<Record<string, unknown>>):
  | { kind: "absent" }
  | { kind: "malformed" }
  | { kind: "statement"; features: Array<{ id: CodevalancheRemoteFeatureId; disabled: boolean }>; issuedAtMs: number } {
  if (!Object.hasOwn(body, "remoteFeatures")) return { kind: "absent" }
  const raw = body.remoteFeatures
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { kind: "malformed" }
  const record = raw as Record<string, unknown>
  const features: Array<{ id: CodevalancheRemoteFeatureId; disabled: boolean }> = []
  let rejected = 0
  for (const id of CODEVALANCHE_REMOTE_FEATURE_IDS) {
    if (!Object.hasOwn(record, id)) continue
    const value = record[id]
    // W6-K1 review MINOR 2: a value this build does not understand (a typo, or
    // a value a newer build adds) drops only that entry, so it can never cancel
    // a "disabled" for another feature in the same signed statement. The
    // signer refuses such values, so a published feed should never carry one.
    if (value !== "disabled" && value !== "enabled") {
      rejected++
      continue
    }
    features.push({ id, disabled: value === "disabled" })
  }
  if (features.length === 0) return rejected > 0 ? { kind: "malformed" } : { kind: "absent" }
  const issuedAtMs = typeof record.issuedAt === "string" && /^\d{4}-\d{2}-\d{2}T/u.test(record.issuedAt)
    ? Date.parse(record.issuedAt)
    : Number.NaN
  if (!Number.isSafeInteger(issuedAtMs)) return { kind: "malformed" }
  return { kind: "statement", features, issuedAtMs }
}

export function createCodevalancheDesktopRemoteKillSwitchStore(input: {
  /** Where the last applied statement is kept; null keeps it in memory only. */
  filePath: string | null
}): CodevalancheDesktopRemoteKillSwitchStore {
  let state: CodevalancheDesktopRemoteKillSwitchState | null = null
  const listeners = new Set<(state: CodevalancheDesktopRemoteKillSwitchState) => void>()
  const current = () => {
    state ??= loadPersisted(input.filePath)
    return state
  }
  return {
    read: current,
    observe(feed) {
      const before = current()
      if (!feed || feed.ok !== true || !feed.body || typeof feed.body !== "object") {
        return { changed: false, outcome: "unverified" }
      }
      const statement = readStatement(feed.body)
      if (statement.kind !== "statement") return { changed: false, outcome: statement.kind }
      const features = { ...before.features }
      let applied = false
      let stale = 0
      let changed = false
      for (const { id, disabled } of statement.features) {
        const previous = before.features[id]
        // A replayed older signed feed cannot undo a newer statement. At the
        // same instant, only the restrictive reading is taken.
        if (previous?.issuedAtMs != null && (statement.issuedAtMs < previous.issuedAtMs
          || (statement.issuedAtMs === previous.issuedAtMs && !disabled))) {
          stale++
          continue
        }
        if (previous?.disabled === disabled && previous.issuedAtMs === statement.issuedAtMs) continue
        features[id] = { disabled, issuedAtMs: statement.issuedAtMs }
        applied = true
        if ((previous?.disabled === true) !== disabled) changed = true
      }
      if (!applied) return { changed: false, outcome: stale === statement.features.length ? "stale" : "unchanged" }
      const next = makeState(features, "feed")
      state = next
      persist(input.filePath, next)
      if (changed) {
        for (const listener of [...listeners]) {
          try { listener(next) } catch { /* A listener cannot undo the switch. */ }
        }
      }
      return { changed, outcome: "applied" }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

type KillSwitchGlobal = typeof globalThis & {
  __codevalancheDesktopRemoteKillSwitch?: { key: string; store: CodevalancheDesktopRemoteKillSwitchStore }
}

/** Where the state lives for this install: `<user data>/remote-kill-switch.json`. */
export function resolveCodevalancheDesktopRemoteKillSwitchPath(env: NodeJS.ProcessEnv): string | null {
  const userDataDir = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  return userDataDir && path.isAbsolute(userDataDir)
    ? path.join(/*turbopackIgnore: true*/ path.resolve(/*turbopackIgnore: true*/ userDataDir), "remote-kill-switch.json")
    : null
}

/**
 * The process-wide store, in a global cell so every server chunk (the feed
 * reader and the Computer Use runtime are bundled apart) shares one state.
 */
export function getCodevalancheDesktopRemoteKillSwitch(
  env: NodeJS.ProcessEnv = getEnvironment(),
): CodevalancheDesktopRemoteKillSwitchStore {
  const cell = globalThis as KillSwitchGlobal
  const filePath = resolveCodevalancheDesktopRemoteKillSwitchPath(env)
  const key = filePath ?? "memory"
  if (cell.__codevalancheDesktopRemoteKillSwitch?.key === key) return cell.__codevalancheDesktopRemoteKillSwitch.store
  const store = createCodevalancheDesktopRemoteKillSwitchStore({ filePath })
  cell.__codevalancheDesktopRemoteKillSwitch = { key, store }
  return store
}

/**
 * What a caller that hands no verifier gets: nothing verifies, so the switch
 * keeps its last known state. The feed read passes the update feed's own
 * Ed25519 verifier (WP S2); this is the fail-closed default, not a second one.
 */
const CODEVALANCHE_DESKTOP_REMOTE_KILL_SWITCH_UNVERIFIED: (document: unknown) => CodevalancheDesktopVerifiedFeed =
  () => ({ ok: false, code: "update_feed_unsigned" })

/** Hands one feed document to the kill switch; never throws into the feed read. */
export function observeCodevalancheDesktopRemoteKillSwitchFeed(input: {
  document: unknown
  verify?: (document: unknown) => CodevalancheDesktopVerifiedFeed
  store?: CodevalancheDesktopRemoteKillSwitchStore
}): CodevalancheDesktopRemoteKillSwitchObservation {
  try {
    const verify = input.verify ?? CODEVALANCHE_DESKTOP_REMOTE_KILL_SWITCH_UNVERIFIED
    return (input.store ?? getCodevalancheDesktopRemoteKillSwitch()).observe(verify(input.document))
  } catch {
    return { changed: false, outcome: "unverified" }
  }
}

/**
 * The moment a verified feed switches Computer Use off, every session ends
 * exactly as for the Settings switch — admissions fenced, waiting approvals
 * released, the live session stopped (the host releases held keys and buttons
 * with it). Turning it back on does nothing here: the next request reads both
 * switches again. A runtime bound while the switch is already off is
 * withdrawn at once.
 */
export function bindCodevalancheComputerUseRuntimeToRemoteKillSwitch(
  runtime: Readonly<{ applySettingsEnabled: (enabled: boolean) => Promise<unknown> }>,
  store: Pick<CodevalancheDesktopRemoteKillSwitchStore, "read" | "subscribe">,
): () => void {
  const stopAll = () => { void runtime.applySettingsEnabled(false).catch(() => undefined) }
  let disabled = store.read().computerUseDisabled
  // W6-K1: the store notifies on any feature's flip; only Computer Use's own
  // move to "off" stops the sessions.
  const unsubscribe = store.subscribe((state) => {
    const wasDisabled = disabled
    disabled = state.computerUseDisabled
    if (disabled && !wasDisabled) stopAll()
  })
  if (disabled) stopAll()
  return unsubscribe
}

/**
 * W6-K1, the stable API other features call: whether a verified signed feed
 * has this feature switched off. Synchronous and cheap (one file read per
 * process, then memory). An unknown id, or a feature never named by a feed,
 * is on. Never throws: a store that cannot be built answers as unreadable
 * state does (Computer Use off, the rest on).
 */
export function isCodevalancheFeatureRemotelyDisabled(
  featureId: string,
  env: NodeJS.ProcessEnv = getEnvironment(),
): boolean {
  if (!isCodevalancheRemoteFeatureId(featureId)) return false
  try {
    return getCodevalancheDesktopRemoteKillSwitch(env).read().features[featureId]?.disabled === true
  } catch {
    return featureId === "computerUse"
  }
}

/** W6-K1: the ids a verified feed currently has switched off. */
export function listCodevalancheRemotelyDisabledFeatures(
  env: NodeJS.ProcessEnv = getEnvironment(),
): CodevalancheRemoteFeatureId[] {
  try {
    return disabledFeatureIds(getCodevalancheDesktopRemoteKillSwitch(env).read())
  } catch {
    return ["computerUse"]
  }
}

/**
 * W6-K1: live changes for one feature. The listener runs (synchronously, from
 * the feed read) only when that feature flips, with its new "disabled" value.
 * Returns the unsubscribe function. Unknown ids never fire.
 */
export function subscribeCodevalancheFeatureRemoteState(
  featureId: string,
  listener: (disabled: boolean) => void,
  store: Pick<CodevalancheDesktopRemoteKillSwitchStore, "read" | "subscribe"> = getCodevalancheDesktopRemoteKillSwitch(),
): () => void {
  if (!isCodevalancheRemoteFeatureId(featureId)) return () => {}
  let disabled = store.read().features[featureId]?.disabled === true
  return store.subscribe((state) => {
    const next = state.features[featureId]?.disabled === true
    if (next === disabled) return
    disabled = next
    listener(next)
  })
}

export function __resetCodevalancheDesktopRemoteKillSwitchForTests(): void {
  delete (globalThis as KillSwitchGlobal).__codevalancheDesktopRemoteKillSwitch
}
