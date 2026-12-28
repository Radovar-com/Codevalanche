import { ArcadeError } from "../../../lib/contracts/arcade/errors.ts"
import type { ArcadeStorage } from "../storage.ts"
import { arcadeIds } from "../api.ts"
import type { ArcadeStage, ArcadeTitleId } from "../api.ts"
import type { ArcadeAttempt, ArcadeLadder, ArcadeRanks } from "../rank.ts"

type ScoreResult = Parameters<ArcadeStage["onResult"]>[0]
type ByGame<T> = Partial<Record<ArcadeTitleId, T>>
type Personal = {
  high: ArcadeAttempt
  rounds: number
  wins: number
  last: number
  privateOnly?: true
}
type Membership = "private" | "active" | "withdrawing"
type ListState = { phase: "loading" | "error" } | { phase: "ready"; board: ArcadeRanks }
type ScoreUpload = "sending" | "sent" | "error"
type ScoreSnapshot = {
  personal: ByGame<Personal>
  mode: Membership
  saved: boolean
  online: boolean
  leaving: boolean
  closed: boolean
  boards: ByGame<ListState>
  uploads: ByGame<ScoreUpload>
}

const empty: ScoreSnapshot = {
  personal: {}, mode: "private", saved: false, online: false, leaving: false, closed: false, boards: {}, uploads: {},
}
const isGame = (id: ArcadeTitleId) => arcadeIds.includes(id)
const integer = (n: unknown, limit = 1_000_000_000): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= limit

function validResult(value: ScoreResult): boolean {
  return !!value && integer(value.score) && integer(value.level, 1_000_000) && typeof value.won === "boolean" &&
    (value.mode === undefined || value.mode === "campaign" || value.mode === "daily")
}

// Construct payloads from allowed fields. Keep arbitrary user text, replay,
// profile key, save files and all host metadata out of the public protocol.
function attempt(id: ArcadeTitleId, result: ScoreResult, attemptId: string): ArcadeAttempt {
  return {
    gameId: id, attemptId, score: result.score, level: result.level,
    won: result.won, mode: result.mode ?? "campaign",
    ...(result.mode === "daily" && typeof result.challenge === "string" && /^\d{4}-\d{2}-\d{2}$/.test(result.challenge)
      ? { challenge: result.challenge } : {}),
  }
}

function readRecords(raw: string | null): ByGame<Personal> {
  if (raw === null) return {}
  if (raw.length > 32_768) throw new ArcadeError("scores_size")
  const data = JSON.parse(raw)
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new ArcadeError("scores_shape")
  const clean: ByGame<Personal> = {}
  for (const id of arcadeIds) {
    if (!Object.hasOwn(data, id)) continue
    const saved: Personal = data[id]
    const high = saved?.high
    if (!high || !validResult(high) || high.gameId !== id ||
      typeof high.attemptId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(high.attemptId) ||
      !integer(saved.rounds) || saved.rounds < 1 || !integer(saved.wins, saved.rounds) ||
      !integer(saved.last, high.score)) throw new ArcadeError("scores_record")
    clean[id] = {
      high: attempt(id, high, high.attemptId), rounds: saved.rounds, wins: saved.wins, last: saved.last,
      ...(saved.privateOnly === true ? { privateOnly: true } : {}),
    }
  }
  return clean
}


function newId() {
  const api = globalThis.crypto
  if (api.randomUUID) return api.randomUUID()
  const b = api.getRandomValues(new Uint8Array(16))
  b[6] = (b[6] & 15) | 64
  b[8] = (b[8] & 63) | 128
  return Array.from(b, (v, i) => ([4, 6, 8, 10].includes(i) ? "-" : "") + v.toString(16).padStart(2, "0")).join("")
}

/**
 * One instance belongs to one profile and one account-bound adapter.
 * No requests on construction, hydration, reconnection or focus. Personal
 * records are durable. Publication requires fresh consent each host session,
 * and no automatic submission is allowed until a successful board visit.
 */
export function createScoreStore(profileKey: string, ladder?: ArcadeLadder, port?:ArcadeStorage) {
  const bound = typeof profileKey === "string" && !!profileKey.trim()
  const base = "cv.arcade.scores.v1:" + JSON.stringify(profileKey)
  const records = base + ":local"
  const consent = base + ":consent"
  let state: ScoreSnapshot = { ...empty, saved: bound && !!port, online: bound && !!ladder }
  let raw: string | null = null
  let generation = 0
  let ticket: string | undefined
  let activated = false
  let retired = false
  const listeners = new Set<() => void>()
  const seen = new WeakMap<ScoreResult, ArcadeTitleId>()
  const reads = new Map<ArcadeTitleId, Promise<void>>()
  const writes = new Map<ArcadeTitleId, { id: string; done: Promise<void> }>()
  let withdrawal: Promise<void> | undefined

  function update(patch: Partial<ScoreSnapshot>) {
    state = { ...state, ...patch }
    listeners.forEach(fn => fn())
  }

  function boundary(mode: Membership) {
    generation++
    activated = false
    reads.clear()
    writes.clear()
    update({ mode, boards: {}, uploads: {} })
  }

  function localOnly() {
    boundary(state.mode === "withdrawing" ? "withdrawing" : "private")
    update({ saved: false })
  }

  // Pull the latest version before every write and request. In particular,
  // another window's withdrawal disables all pending auto-submissions here.
  function sync() {
    if (!state.saved || !port) return
    try {
      const current = port.getItem(consent)
      const mode = current === "withdrawing" ? current : (ticket && current === ticket ? "active" : "private")
      if (mode !== state.mode) {
        if (mode !== "active") ticket = undefined
        boundary(mode)
      }
      const value = port.getItem(records)
      if (value !== raw) {
        const personal = readRecords(value)
        raw = value
        update({ personal, uploads: {} })
      }
    } catch { localOnly() }
  }
  sync()

  function persistMode(mode: Membership) {
    if (!state.saved || !port) return false
    try {
      if (mode !== "active") ticket = undefined
      if (mode === "private") port.removeItem(consent)
      else if (mode === "active") {
        ticket = newId()
        port.setItem(consent, ticket)
      } else port.setItem(consent, mode)
      boundary(mode)
      return true
    } catch {
      // If the quota is exhausted, remove the opt-in flag without touching records.
      if (mode !== "active") {
        try { port.removeItem(consent) } catch { return localOnly() }
      }
      localOnly()
      return false
    }
  }

  function join() {
    sync()
    if (retired || !state.online || state.closed || state.leaving || state.mode !== "private") return false
    return persistMode("active")
  }

  function enabled(id: ArcadeTitleId, era: number) {
    sync()
    return !retired && state.saved && state.online && state.mode === "active" &&
      !state.leaving && !state.closed && generation === era && isGame(id)
  }

  // Only the visible board, an explicit game selection or the refresh button
  // calls list(). Sharing the pending promise also covers repeated gestures.
  function list(id: ArcadeTitleId): Promise<void> {
    const era = generation
    if (!ladder || !enabled(id, era)) return Promise.resolve()
    const current = reads.get(id)
    if (current) return current
    update({ boards: { ...state.boards, [id]: { phase: "loading" } } })
    const done = Promise.resolve().then(async () => {
      try {
        if (!enabled(id, era)) return
        const board = await ladder.list(id)
        if (!enabled(id, era)) return
        activated = true
        const uploads = { ...state.uploads }
        if (!writes.has(id)) delete uploads[id]
        update({ boards: { ...state.boards, [id]: { phase: "ready", board } }, uploads })
      } catch {
        if (enabled(id, era)) {
          activated = false
          update({ boards: { ...state.boards, [id]: { phase: "error" } } })
        }
      }
    }).finally(() => { if (reads.get(id) === done) reads.delete(id) })
    reads.set(id, done)
    return done
  }

  function submit(id: ArcadeTitleId): Promise<void> {
    const era = generation
    if (!ladder || !enabled(id, era) || !activated) return Promise.resolve()
    const high = state.personal[id]?.high
    const board = state.boards[id]
    if (!high || state.personal[id]?.privateOnly || state.uploads[id] === "sent" ||
      (board?.phase === "ready" && (board.board.me?.score ?? -1) >= high.score)) return Promise.resolve()
    const previous = writes.get(id)
    if (previous?.id === high.attemptId) return previous.done
    update({ uploads: { ...state.uploads, [id]: "sending" } })
    const current = () => enabled(id, era) && state.personal[id]?.high.attemptId === high.attemptId
    const done = (previous?.done ?? Promise.resolve()).then(async () => {
      try {
        if (!current()) return
        await ladder.submit({ ...high })
        if (current()) update({ uploads: { ...state.uploads, [id]: "sent" } })
      } catch {
        if (current()) update({ uploads: { ...state.uploads, [id]: "error" } })
      }
    }).finally(() => { if (writes.get(id)?.done === done) writes.delete(id) })
    writes.set(id, { id: high.attemptId, done })
    return done
  }

  function saveRecords(personal: ByGame<Personal>) {
    if (state.saved && port) {
      try {
        const value = JSON.stringify(personal)
        port.setItem(records, value)
        raw = value
      } catch { localOnly() }
    }
    update({ personal })
  }

  function record(id: ArcadeTitleId, result: ScoreResult): void {
    if (retired || !isGame(id) || !validResult(result) || seen.get(result) === id) return
    seen.set(result, id)
    sync()
    const old = state.personal[id]
    const improved = !old || old.high.score < result.score
    const personal = {
      ...state.personal,
      [id]: {
        high: improved ? attempt(id, result, newId()) : old.high,
        rounds: (old?.rounds ?? 0) + 1,
        wins: (old?.wins ?? 0) + Number(result.won),
        last: result.score,
        ...(!improved && old?.privateOnly ? { privateOnly: true as const } : {}),
      },
    }
    const uploads = { ...state.uploads }
    if (improved) delete uploads[id]
    saveRecords(personal)
    update({ uploads: state.saved ? uploads : {} })
    if (improved && activated) void submit(id)
  }

  function withdraw(): Promise<void> {
    if (withdrawal) return withdrawal
    if (retired || !state.online || state.closed || !ladder) return Promise.resolve()
    // Refuse new uploads before waiting for older calls to finish. A failed
    // withdrawal is sticky and can only be retried by an explicit action.
    sync()
    const pending = [...reads.values(), ...Array.from(writes.values(), w => w.done)]
    if (!persistMode("withdrawing")) boundary("withdrawing")
    // The server retains withdrawal receipts. Do not offer a retired
    // attempt again, even if a future session consents to new records.
    const retained = { ...state.personal }
    for (const id of arcadeIds) {
      const current = retained[id]
      if (current) retained[id] = { ...current, privateOnly: true }
    }
    saveRecords(retained)
    update({ leaving: true })
    withdrawal = Promise.allSettled(pending).then(async () => {
      try {
        await ladder.withdraw()
        if (!persistMode("private")) boundary("private")
        update({ closed: true })
      } catch {
        // Preserve the local opt-out. The screen says that the deletion is unconfirmed.
        boundary("withdrawing")
      } finally {
        withdrawal = undefined
        update({ leaving: false })
      }
    })
    return withdrawal
  }

  function subscribe(notify: () => void) {
    listeners.add(notify)
    retired = false
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key === records || event.key === consent) sync()
    }
    if (typeof window !== "undefined") window.addEventListener("storage", changed)
    sync()
    return () => {
      listeners.delete(notify)
      if (typeof window !== "undefined") window.removeEventListener("storage", changed)
      if (!listeners.size) retired = true
    }
  }

  return {
    record, best: (id: ArcadeTitleId) => state.personal[id]?.high.score ?? 0,
    list, submit, join, withdraw, subscribe,
    snapshot: () => state, serverSnapshot: () => empty,
  }
}
