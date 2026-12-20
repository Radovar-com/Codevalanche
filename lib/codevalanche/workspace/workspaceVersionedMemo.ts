import { getEnvironment } from '../../config/environment.ts'
/**
 * WORK DERIVED FROM A VERSIONED READ, KEPT UNTIL THE VERSION MOVES.
 *
 * A slot names WHAT was derived (one conversation of one workspace, one turn
 * journal file); a version names EXACTLY the bytes it was derived from (a
 * SHA-256 of a ledger's source, a committed message-store HEAD). A slot holds
 * one version at a time: asking for any other version is a miss and drops what
 * the slot held, so nothing derived from an older state is ever handed out --
 * the moment the source moves, the next reader rebuilds.
 *
 * Versions are content, never a filesystem timestamp: `workspaceLedger.ts`
 * documents that a same-size rewrite on Windows can keep mtime and ctime, so a
 * timestamp key could serve a stale answer.
 *
 * BOUNDS. A slot count; a cost budget, in estimated heap bytes
 * (`estimateCodevalancheMemoValueBytes`); and an idle lifetime. Least recently
 * used goes first. A value larger than the whole budget is still kept, ALONE --
 * every other slot is evicted for it -- up to a hard per-value ceiling: refusing
 * it would make the one thread that most needs the memo (the heaviest one)
 * rebuild on every page with nothing to say so (review 2026-10-08: a 4 000-
 * message thread with 12 KB answers rebuilt all 34 of its pages). Only a value
 * above the ceiling is refused, and `set` says so.
 *
 * IDLE RELEASE. Expired slots are swept on every access AND by one unref()'d
 * timer, armed only while the memo holds something and due when its oldest slot
 * expires: an idle process releases what it held without anyone asking, and an
 * empty memo has no timer at all.
 */
export type CodevalancheVersionedMemoLimits = {
  maxSlots: number
  /** The budget the slots share, in estimated heap bytes. */
  maxCost: number
  /** The largest single value ever kept; one above `maxCost` is kept alone. */
  maxValueCost: number
  idleMs: number
}

export type CodevalancheVersionedMemo<T> = {
  /** The value derived from exactly `version`, or undefined. */
  get(slot: string, version: string): T | undefined
  /** Keeps `value` for `version`; false when it is above the per-value ceiling and was not kept. */
  set(slot: string, version: string, value: T, cost: number): boolean
  clear(): void
  readonly size: number
  readonly cost: number
}

/** Arms a one-shot callback and returns how to cancel it. */
export type CodevalancheVersionedMemoScheduler = (callback: () => void, delayMs: number) => () => void

type Held<T> = { version: string; value: T; cost: number; usedAt: number }

const limitsByMemo = new WeakMap<object, CodevalancheVersionedMemoLimits>()

const unrefTimer: CodevalancheVersionedMemoScheduler = (callback, delayMs) => {
  const timer = setTimeout(callback, delayMs)
  // A memo must never keep a process alive on its own.
  timer.unref?.()
  return () => clearTimeout(timer)
}

export function createCodevalancheVersionedMemo<T>(options: CodevalancheVersionedMemoLimits & {
  now?: () => number
  schedule?: CodevalancheVersionedMemoScheduler
}): CodevalancheVersionedMemo<T> {
  const now = options.now ?? Date.now
  const schedule = options.schedule ?? unrefTimer
  const limits: CodevalancheVersionedMemoLimits = {
    maxSlots: options.maxSlots,
    maxCost: options.maxCost,
    maxValueCost: Math.max(options.maxCost, options.maxValueCost),
    idleMs: options.idleMs,
  }
  const slots = new Map<string, Held<T>>()
  let total = 0
  let cancelSweep: (() => void) | null = null

  function drop(slot: string, held: Held<T>) {
    slots.delete(slot)
    total -= held.cost
  }

  function sweep(at: number) {
    for (const [slot, held] of slots) {
      if (at - held.usedAt > limits.idleMs) drop(slot, held)
    }
  }

  function armSweep() {
    if (cancelSweep || slots.size === 0) return
    // Map order is least recently used first, so the first slot expires first.
    const oldest = slots.values().next().value as Held<T>
    const delay = Math.max(0, oldest.usedAt + limits.idleMs - now()) + 1
    cancelSweep = schedule(() => {
      cancelSweep = null
      sweep(now())
      armSweep()
    }, delay)
  }

  const memo: CodevalancheVersionedMemo<T> = {
    get(slot, version) {
      const at = now()
      sweep(at)
      const held = slots.get(slot)
      if (!held) return undefined
      if (held.version !== version) {
        drop(slot, held)
        return undefined
      }
      held.usedAt = at
      slots.delete(slot)
      slots.set(slot, held)
      return held.value
    },
    set(slot, version, value, cost) {
      const at = now()
      sweep(at)
      const existing = slots.get(slot)
      if (existing) drop(slot, existing)
      const weight = Math.max(0, Math.ceil(cost))
      if (weight > limits.maxValueCost) return false
      // Evict least recently used until the value fits. One above the shared
      // budget never fits, so it evicts every other slot and is kept alone.
      for (const [candidate, held] of slots) {
        if (slots.size < limits.maxSlots && total + weight <= limits.maxCost) break
        drop(candidate, held)
      }
      slots.set(slot, { version, value, cost: weight, usedAt: at })
      total += weight
      armSweep()
      return true
    },
    clear() {
      slots.clear()
      total = 0
      cancelSweep?.()
      cancelSweep = null
    },
    get size() {
      return slots.size
    },
    get cost() {
      return total
    },
  }
  limitsByMemo.set(memo, limits)
  return memo
}

function sharedMemoKey(name: string) {
  return Symbol.for(`codevalanche.workspace.versionedMemo.${name}.v1`)
}

/**
 * One memo per process, whatever chunk asks for it: Next can give each route
 * its own copy of a module, and two copies of a memo would each hold a copy of
 * the same thread.
 */
export function sharedCodevalancheVersionedMemo<T>(
  name: string,
  create: () => CodevalancheVersionedMemo<T>,
): CodevalancheVersionedMemo<T> {
  const cells = globalThis as typeof globalThis & { [cell: symbol]: CodevalancheVersionedMemo<T> | undefined }
  return cells[sharedMemoKey(name)] ??= create()
}

/** Test seam: other limits for the named shared memo, emptied before and after `run`. Unavailable outside NODE_ENV=test. */
export async function withCodevalancheVersionedMemoLimitsForTest<R>(
  name: string,
  overrides: Partial<CodevalancheVersionedMemoLimits>,
  run: () => Promise<R>,
): Promise<R> {
  if (getEnvironment().NODE_ENV !== "test") throw new Error("codevalanche_versioned_memo_limits_test_only")
  const memo = (globalThis as typeof globalThis & { [cell: symbol]: object | undefined })[sharedMemoKey(name)]
  const limits = memo ? limitsByMemo.get(memo) : undefined
  if (!memo || !limits) throw new Error(`codevalanche_versioned_memo_unknown:${name}`)
  const saved = { ...limits }
  Object.assign(limits, overrides)
  ;(memo as CodevalancheVersionedMemo<unknown>).clear()
  try {
    return await run()
  } finally {
    Object.assign(limits, saved)
    ;(memo as CodevalancheVersionedMemo<unknown>).clear()
  }
}

/** Freezes a value the memo shares between readers, so a reader cannot change what the next one is handed. */
export function deepFreezeCodevalancheMemoValue<T>(value: T, seen = new WeakSet<object>()): T {
  if (!value || typeof value !== "object") return value
  const object = value as object
  if (seen.has(object)) return value
  seen.add(object)
  for (const nested of Object.values(object)) deepFreezeCodevalancheMemoValue(nested, seen)
  return Object.freeze(value)
}

// Any UTF-16 code unit above Latin-1 (surrogates included): V8 stores the string two-byte.
const NON_LATIN1 = /[\u0100-\uffff]/

/**
 * What a plain value holds alive in the V8 heap, estimated from its shape.
 *
 * A string costs one byte per character when every character fits in Latin-1
 * (V8 stores those one-byte) and two otherwise, plus its header; an object a
 * header plus a slot per property; an array a header plus a slot per element.
 * Shared references are counted once. The first estimate charged two bytes per
 * character to everything and refused threads at a third of the real memory
 * the budget allows (review 2026-10-08: 1.29 MiB real against 3.99 estimated).
 */
export function estimateCodevalancheMemoValueBytes(value: unknown, seen = new WeakSet<object>()): number {
  if (typeof value === "string") {
    // `Buffer.byteLength` is native: equal to the length only for pure ASCII.
    if (Buffer.byteLength(value, "utf8") === value.length) return 16 + value.length
    return 16 + value.length * (NON_LATIN1.test(value) ? 2 : 1)
  }
  if (typeof value === "number") return 8
  if (!value || typeof value !== "object") return 0
  if (seen.has(value)) return 0
  seen.add(value)
  if (Array.isArray(value)) {
    let bytes = 16 + 8 * value.length
    for (const item of value) bytes += estimateCodevalancheMemoValueBytes(item, seen)
    return bytes
  }
  let bytes = 24
  for (const nested of Object.values(value)) bytes += 8 + estimateCodevalancheMemoValueBytes(nested, seen)
  return bytes
}
