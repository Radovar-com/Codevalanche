// Ș3 pasul 3 (28 Nov 2026): the response shapes the engine gives the screens.
// Each file under contracts/workspace_route_shapes/ is written by a Rust test
// in the crate that answers those routes, which turns red when a field is
// renamed, removed or retyped. This side holds the files to the route
// contract and keeps the covered count from going down.
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import test from "node:test"

const root = new URL("../../", import.meta.url)
const contract = JSON.parse(readFileSync(new URL("contracts/workspace_routes.json", root), "utf8")) as { routes: { path: string }[] }
const routes = new Set(contract.routes.map(route => route.path))
const folder = new URL("contracts/workspace_route_shapes/", root)
const shapes = readdirSync(folder).filter(name => name.endsWith(".json")).map(name => ({
  name, document: JSON.parse(readFileSync(new URL(name, folder), "utf8")) as Record<string, { status: number; body: unknown }>,
}))

// Raise this when a crate pins more reads; it never goes down.
const COVERED_AT_LEAST = 39

test("every pinned response belongs to a route the screens ask for", () => {
  for (const { name, document } of shapes) {
    for (const key of Object.keys(document)) {
      const match = /^(GET|POST|PUT|PATCH|DELETE) (\/api\/\S+)$/u.exec(key)
      assert.ok(match, `${name}: ${key} is "METHOD /api/route"`)
      assert.ok(routes.has(match[2]!), `${name}: ${match[2]} is not in contracts/workspace_routes.json`)
      assert.equal(typeof document[key]!.status, "number")
      assert.ok(document[key]!.body !== undefined)
    }
  }
})

// A "-refusals.json" file pins the refusal a screen shows (for example Codex
// missing on the computer); every other file pins success.
const refusal = (name: string) => name.endsWith("-refusals.json")
test("a pinned read answers 2xx: the shape is the one a screen sees on success", () => {
  for (const { name, document } of shapes.filter(file => !refusal(file.name))) {
    for (const [key, entry] of Object.entries(document)) {
      assert.ok(entry.status >= 200 && entry.status < 300, `${name}: ${key} answered ${entry.status}`)
    }
  }
})

test("a pinned refusal answers 4xx or 5xx, and is what the screen shows on that computer", () => {
  for (const { name, document } of shapes.filter(file => refusal(file.name))) {
    for (const [key, entry] of Object.entries(document)) {
      assert.ok(entry.status >= 400 && entry.status < 600, `${name}: ${key} answered ${entry.status}`)
    }
  }
})

test("the number of screen reads with a pinned shape never goes down", () => {
  const covered = shapes.reduce((total, { document }) => total + Object.keys(document).length, 0)
  assert.ok(covered >= COVERED_AT_LEAST, `${covered} pinned reads, expected at least ${COVERED_AT_LEAST}`)
})
