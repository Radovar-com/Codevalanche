/**
 * Ownership of the durable session record.
 *
 * The case that matters is the one that only shows up after a crash: the
 * relaunched window has a new id and finds a record owned by its own dead
 * predecessor. If it treats that as a live conflict it refuses to save forever,
 * and recovery becomes the reason work stops being saved.
 *
 * Everything ambiguous resolves to `conflict`, which is a banner the user can
 * act on, rather than to `adopt`, which takes a record from a window that may
 * still be using it.
 */
import assert from "node:assert/strict"
import test from "node:test"

import {
  buildCodevalancheSessionWriterId,
  CODEVALANCHE_SESSION_WRITER_STALE_AFTER_MS,
  decideCodevalancheSessionOwnership,
  resolveCodevalancheSessionWriterId,
} from "../../lib/codevalanche/recovery/sessionWriterIdentity.ts"

const NOW = Date.parse("2026-08-24T12:00:00.000Z")

function at(offsetMs: number): string {
  return new Date(NOW - offsetMs).toISOString()
}

test("a fresh writer id is unique and storage-key safe", () => {
  const ids = new Set(Array.from({ length: 200 }, () => buildCodevalancheSessionWriterId()))
  assert.equal(ids.size, 200)
  for (const id of ids) assert.match(id, /^window_[A-Za-z0-9_-]+$/u)
})

test("a record another window just wrote is a conflict, not something to take", () => {
  const decision = decideCodevalancheSessionOwnership({ storedSavedAt: at(2_000), nowMs: NOW })
  assert.equal(decision.decision, "conflict")
  assert.equal(decision.reason, "writer_active")
})

test("a record untouched for far longer than any live window would leave it is adopted", () => {
  const decision = decideCodevalancheSessionOwnership({
    storedSavedAt: at(CODEVALANCHE_SESSION_WRITER_STALE_AFTER_MS + 1_000),
    nowMs: NOW,
  })
  assert.equal(decision.decision, "adopt")
  assert.equal(decision.reason, "writer_stale")
})

test("the boundary itself adopts, so the threshold is inclusive and not a dead zone", () => {
  const decision = decideCodevalancheSessionOwnership({
    storedSavedAt: at(CODEVALANCHE_SESSION_WRITER_STALE_AFTER_MS),
    nowMs: NOW,
  })
  assert.equal(decision.decision, "adopt")
})

test("one millisecond short of the threshold is still a conflict", () => {
  const decision = decideCodevalancheSessionOwnership({
    storedSavedAt: at(CODEVALANCHE_SESSION_WRITER_STALE_AFTER_MS - 1),
    nowMs: NOW,
  })
  assert.equal(decision.decision, "conflict")
})

test("an unreadable timestamp is a conflict, because it proves nothing", () => {
  const decision = decideCodevalancheSessionOwnership({ storedSavedAt: "yesterday", nowMs: NOW })
  assert.equal(decision.decision, "conflict")
  assert.equal(decision.reason, "clock_unusable")
})

test("a record stamped in the future is a conflict rather than a negative age", () => {
  const decision = decideCodevalancheSessionOwnership({ storedSavedAt: at(-60_000), nowMs: NOW })
  assert.equal(decision.decision, "conflict")
  assert.equal(decision.reason, "clock_unusable")
})

test("the stale threshold is far above the autosave window it has to outlast", () => {
  // A live window writes on every meaningful edit; the threshold must be an
  // order of magnitude clear of that so ordinary typing never trips adoption.
  assert.ok(CODEVALANCHE_SESSION_WRITER_STALE_AFTER_MS >= 60_000)
})

// --------------------------------------------------------------------------
// Per-window persistence
// --------------------------------------------------------------------------

function withSessionStorage<T>(store: Map<string, string> | null, fn: () => T): T {
  const previous = (globalThis as { window?: unknown }).window
  ;(globalThis as { window?: unknown }).window = store
    ? {
        sessionStorage: {
          getItem: (key: string) => store.get(key) ?? null,
          setItem: (key: string, value: string) => void store.set(key, value),
        },
      }
    : {
        sessionStorage: {
          getItem: () => {
            throw new Error("storage disabled")
          },
          setItem: () => {
            throw new Error("storage disabled")
          },
        },
      }
  try {
    return fn()
  } finally {
    if (previous === undefined) delete (globalThis as { window?: unknown }).window
    else (globalThis as { window?: unknown }).window = previous
  }
}

test("the same window keeps its id across a reload", () => {
  const store = new Map<string, string>()
  const first = withSessionStorage(store, resolveCodevalancheSessionWriterId)
  const second = withSessionStorage(store, resolveCodevalancheSessionWriterId)
  assert.equal(second, first)
})

test("a different window gets a different id, so two windows can be told apart", () => {
  const a = withSessionStorage(new Map(), resolveCodevalancheSessionWriterId)
  const b = withSessionStorage(new Map(), resolveCodevalancheSessionWriterId)
  assert.notEqual(a, b)
})

test("storage being unavailable yields an id rather than throwing during startup", () => {
  const id = withSessionStorage(null, resolveCodevalancheSessionWriterId)
  assert.match(id, /^window_/u)
})

for (const failure of ["session", "confirmation"] as const) {
  test("a failed " + failure + " write never authorizes a stale recovery marker", async () => {
    const { observeSessionWriter } = await import("../../lib/codevalanche/recovery/sessionWriterIdentity.ts")
    let stop: () => void = () => assert.fail("observer did not start")
    const view = {
      navigator: {
        locks: {
          request(name: string, _options: unknown, run: (lock: unknown) => Promise<void>) {
            return run(name.endsWith(":inherited") ? null : {})
          },
          query: async () => ({ held: [], pending: [] }),
        },
      },
      sessionStorage: {
        setItem() { if (failure === "session") throw new Error("storage denied") },
      },
      localStorage: {
        getItem: () => "previous",
        setItem() { throw new Error("marker denied") },
      },
    } as unknown as Window
    const writer = await new Promise<import("../../lib/codevalanche/recovery/sessionWriterIdentity.ts").SessionWriterLease>((resolve) => {
      stop = observeSessionWriter(view, "inherited", resolve)
    })
    try {
      assert.notEqual(writer.id, "inherited")
      writer.saved()
      assert.equal(await writer.released("previous"), false)
    } finally {
      stop()
    }
  })
}
