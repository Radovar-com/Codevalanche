import assert from "node:assert/strict"
import test from "node:test"
import { levels } from "../../../components/arcade/bloomfall/campaign.ts"
import { createGame, play } from "../../../components/arcade/bloomfall/engine.ts"
import {
  advance, openBook, openRound, resume, today,
} from "../../../components/arcade/bloomfall/progress.ts"
import type { BloomProgress, SavePort } from "../../../components/arcade/bloomfall/progress.ts"

const initial = () => openBook("new", { getItem: () => null, setItem() {} }).read().p

function memory() {
  const values = new Map<string, string>()
  const port: SavePort = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, raw) => { values.set(key, raw) },
  }
  return { values, port }
}

function firstMove(p: BloomProgress) {
  const move = { type: "swap", a: 9, b: 16 } as const
  const level = levels[0]!
  const turn = play(level, resume(p), move)
  assert.ok(turn)
  return advance(p, move, turn.state, level)
}

test("unavailable local storage yields a playable local board and reports failed writes", () => {
  const port: SavePort = {
    getItem() { throw new Error("storage unavailable") },
    setItem() { throw new Error("storage unavailable") },
  }
  const book = openBook("private", port)
  const { p, state, issue } = book.read()
  assert.equal(issue, "unavailable")
  assert.deepEqual(p, initial())
  assert.deepEqual(state, createGame(levels[0]!))
  const next = firstMove(p)
  assert.equal(resume(next).turn, 1)
  assert.equal(book.write(next), "unavailable")
})

test("a temporarily unreadable profile stays protected until a successful read", () => {
  const { values, port } = memory()
  const key = "temporary"
  let denied = true
  const book = openBook(key, {
    getItem(k) {
      if (denied) throw new Error("disabled")
      return port.getItem(k)
    },
    setItem: port.setItem,
  })
  const { issue, p } = book.read()
  assert.equal(issue, "unavailable")
  denied = false
  assert.equal(book.write(firstMove(p)), "unavailable")
  assert.equal(values.has(key), false)
  assert.equal(book.read().issue, "ok")
  assert.equal(book.write(firstMove(p)), "ok")
})

test("a quota error keeps the previous save intact and a later write can succeed", () => {
  const { values, port } = memory()
  const key = "temporary"
  const original = JSON.stringify(initial())
  values.set(key, original)
  let full = true
  const book = openBook(key, {
    getItem: port.getItem,
    setItem(k, raw) {
      if (full) throw new Error("quota exceeded")
      port.setItem(k, raw)
    },
  })
  const next = firstMove(book.read().p)
  assert.equal(book.write(next), "unavailable")
  assert.equal(values.get(key), original)
  full = false
  assert.equal(book.write(next), "ok")
  assert.deepEqual(openBook(key, port).read().p, next)
})

test("damaged saves stay untouched until a valid profile is explicitly reread", () => {
  const { values, port } = memory()
  const key = "damaged"
  const invalidAction = {
    ...initial(),
    slots: { "1": { stars: 0, score: 0, path: [{ type: "power", at: 4 }] } },
  }
  const cases = [
    "{", "null", " ".repeat(256001),
    JSON.stringify({ ...initial(), version: 7 }),
    JSON.stringify({ ...initial(), current: "40" }),
    JSON.stringify({ ...initial(), current: "2026-02-29" }),
    JSON.stringify(invalidAction),
    JSON.stringify({ ...initial(), settings: { ...initial().settings, music: 101 } }),
  ]
  for (const raw of cases) {
    values.set(key, raw)
    const book = openBook(key, port)
    const { issue, p, state } = book.read()
    assert.equal(issue, "damaged")
    assert.equal(values.get(key), raw)
    assert.deepEqual(p, initial())
    assert.deepEqual(state, createGame(levels[0]!))
    const fallback = firstMove(p)
    assert.equal(resume(fallback).turn, 1)
    assert.equal(book.write(fallback), "damaged")
    assert.equal(values.get(key), raw)
    values.set(key, JSON.stringify(initial()))
    assert.equal(book.write(fallback), "damaged")
    assert.equal(book.read().issue, "ok")
    assert.equal(book.write(fallback), "ok")
    assert.deepEqual(book.read().p, fallback)
  }
})

test("mute, independent music and effects volumes, assistance and profile isolation", () => {
  const { port } = memory()
  const book = openBook("Ada", port)
  const { p } = book.read()
  assert.equal(p.settings.muted, true)
  const next = firstMove(p)
  next.settings = { music: 0, effects: 100, muted: false, assist: false }
  assert.equal(book.write(next), "ok")
  const reopened = openBook("Ada", port).read()
  assert.deepEqual(reopened.p.settings, next.settings)
  assert.equal(reopened.state.turn, 1)
  assert.deepEqual(openBook("Dan", port).read().p, initial())
  const silent = { ...next, settings: { ...next.settings, muted: true } }
  assert.equal(book.write(silent), "ok")
  assert.deepEqual(openBook("Ada", port).read().p.settings, silent.settings)
  for (const wrong of [{ music: -1 }, { effects: 100.1 }, { muted: 1 }, { assist: "yes" }]) {
    const bad = JSON.stringify({ ...next, settings: { ...next.settings, ...wrong } })
    assert.equal(openBook("bad", { getItem: () => bad, setItem() {} }).read().issue, "damaged")
  }
})

test("a stale window cannot replace another window's newer save or undo its deletion", () => {
  const { values, port } = memory()
  const key = "shared"
  const old = openBook(key, port)
  const fresh = openBook(key, port)
  const a = old.read()
  const b = fresh.read()
  const newer = firstMove(b.p)
  assert.equal(fresh.write(newer), "ok")
  assert.equal(old.write(a.p), "changed")
  assert.deepEqual(openBook(key, port).read().p, newer)
  assert.equal(old.write(a.p), "changed")
  const latest = old.read()
  assert.deepEqual(latest.p, newer)
  assert.equal(old.write(latest.p), "ok")
  values.delete(key)
  assert.equal(old.write(latest.p), "changed")
  assert.equal(values.has(key), false)
})

test("the selected daily is stable across midnight and a locked level cannot replace it", () => {
  const before = today(new Date(2026, 11, 31, 23, 59))
  const after = today(new Date(2027, 0, 1, 0, 0))
  assert.equal(before, "2026-12-31")
  assert.equal(after, "2027-01-01")
  const daily = openRound(initial(), before, false)
  const { port } = memory()
  const book = openBook("rollover", port)
  book.read()
  assert.equal(book.write(daily), "ok")
  const restored = openBook("rollover", port).read()
  assert.equal(restored.p.current, before)
  assert.deepEqual(restored.state, resume(daily))
  assert.equal(openRound(restored.p, "2", false), restored.p)
  assert.equal(openRound(restored.p, after, false).current, after)
})
