import assert from "node:assert/strict"
import test from "node:test"
import { stripTypeScriptTypes } from "node:module"
import { readFileSync } from "node:fs"
import {
  readVitrinaCoverage, readVitrinaColors, readVitrinaIcons, vitrinaColorKinds,
} from "../../lib/client-runtime/vitrinaInventories.ts"
import { VITRINA_COVERAGE_CATEGORIES } from "../../lib/localization/codevalancheVitrinaCoverageCopy.ts"

const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const catalog = JSON.parse(read("app/studio/vitrina/_fixtures/icon-comparison-catalog.json"))
const route = (source: string) => read("app/studio/vitrina/_components/Codevalanche" + source + ".tsx")
const line = { path: "example.ts", line: 1, context: "color" }
const entry = { kind: "token", value: "--cv-accent", preview: "", locations: [line] }
const colors = { scanned: 1, unreadable: [], entries: [entry] }
const file = { path: "example.ts", kind: "product-ui", ownership: "feature", routes: [], categories: ["media"],
  previews: [], sharedModules: [], interactions: [], exportedComponents: [], evidence: [{ line: 1, symbol: "glyph", category: "media", source: "export" }] }
const coverage = {
  schemaVersion: 1, scope: "static-source-inventory", routes: [], files: [file],
  totals: { files: 1, routes: 0, routeLinkedFiles: 0, categories: Object.fromEntries(VITRINA_COVERAGE_CATEGORIES.map(value => [value, Number(value === "media")])) },
}

async function applyToPanel(name: string) {
  const panel = route(name)
  const start = panel.search(/^    (?:void readVitrina|fetch\("\/vitrina)/mu)
  const end = panel.indexOf("\n    return () =>", start)
  assert.ok(start > 0 && end > start)
  const request = new AbortController()
  const saved: unknown[] = []
  let failed = false
  const ports = {
    readVitrinaCoverage, readVitrinaColors, readVitrinaIcons, request, controller: request,
    setInventory: saved.push.bind(saved), setCatalog: saved.push.bind(saved), setFailed(value: boolean) { failed = value },
    CodevalancheStudioError: Error, CODEVALANCHE_STUDIO_ERROR_CODE: {},
  }
  const callback = stripTypeScriptTypes("async function load(){return " + panel.slice(start, end).trimStart().replace(/^void /u, "") + "\n}")
  await Function(...Object.keys(ports), callback + "\nreturn load()")(...Object.values(ports))
  return { saved, failed }
}

test("Vitrina coverage keeps valid files without accepting unknown layouts", async t => {
  let answer = { ...coverage, files: [file, { ...file, path: "invalid.ts", categories: ["unknown"] }, file] }
  t.mock.method(globalThis, "fetch", async () => Response.json(answer))
  const mixed = await applyToPanel("CoverageGallery")
  assert.equal(mixed.failed, true)
  assert.deepEqual(mixed.saved, [{ ...coverage, partial: true }])
  answer = { ...coverage, schemaVersion: 2 }
  assert.deepEqual(await applyToPanel("CoverageGallery"), { saved: [], failed: true })
})

test("Vitrina colors retain usable locations with a retry after a broken row", async t => {
  const answer = { ...colors, entries: [{ ...entry, locations: [null, line] }, { ...entry, value: "--bad", locations: [] }] }
  t.mock.method(globalThis, "fetch", async () => Response.json(answer))
  const mixed = await applyToPanel("VitrinaColorSources")
  assert.equal(mixed.failed, true)
  assert.deepEqual(mixed.saved, [{ ...colors, entries: [{ ...entry, partial: true }], partial: true }])
})

test("Vitrina icon catalog accepts the checked fixture and marks an invalid comparison", async t => {
  let answer = catalog
  t.mock.method(globalThis, "fetch", async () => Response.json(answer))
  const complete = await readVitrinaIcons(new AbortController().signal)
  assert.ok(complete && !complete.partial)
  assert.equal(complete.items.length, catalog.counts.total)
  answer = { ...catalog, items: [null, ...catalog.items, catalog.items[0]] }
  const mixed = await applyToPanel("IconComparisonPanel")
  assert.equal(mixed.failed, true)
  assert.deepEqual(mixed.saved, [{ ...complete, partial: true }])
})

test("Vitrina reads only the three local GET inventories and handles cancellation", async t => {
  const requested: string[] = []
  const controller = new AbortController()
  let bad = false
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    assert.equal(init.method, "GET")
    assert.equal(init.cache, "no-store")
    assert.equal(init.signal, controller.signal)
    requested.push(path)
    if (bad) return Response.json(colors, { status: 503 })
    return Response.json(path.includes("colors") ? colors : path.includes("coverage") ? coverage : catalog)
  })
  for (const load of [readVitrinaColors, readVitrinaCoverage, readVitrinaIcons]) {
    const body = await load(controller.signal)
    assert.ok(body && !body.partial)
  }
  assert.deepEqual(requested, ["/vitrina/colors.json", "/vitrina/coverage.json", "/vitrina/icons-compare.json"])
  bad = true
  assert.equal(await readVitrinaColors(controller.signal), null)
  bad = false
  controller.abort()
  assert.equal(await readVitrinaColors(controller.signal), null)
})

test("Vitrina readers track the two inventory owners and the development route limits", () => {
  const source = read("scripts/generate-vitrina-coverage.mjs")
  const colors = read("scripts/generate-vitrina-colors.mjs")
  const list = (text: string, key: string) => [...text.split("const " + key + " = [")[1].split("]")[0].matchAll(/"([^"]+)"/gu)].map(match => match[1])
  assert.deepEqual(list(source, "CATEGORY_NAMES"), [...VITRINA_COVERAGE_CATEGORIES])
  assert.deepEqual(list(colors, "categoryOrder"), vitrinaColorKinds)
  for (const token of ['schemaVersion: 1', 'scope: "static-source-inventory"', 'routes, categories, previews:', 'routeLinkedFiles, categories: categoryCounts',
    'category, symbol, line, source', 'sharedModules:', 'interactions:', 'exportedComponents:']) assert.ok(source.includes(token), token)
  for (const token of ["return { scanned, unreadable, entries }", "kind, value, preview, locations:", "path: file, line, context"]) assert.ok(colors.includes(token), token)
  for (const name of ["colors", "coverage", "icons-compare"]) {
    const owner = read("app/vitrina/" + name + ".json/route.ts")
    assert.ok(owner.includes('process.env.NODE_ENV !== "development"'))
    assert.ok(owner.includes(name === "icons-compare" ? "icon-comparison-catalog.json" : "generate-vitrina-" + name + ".mjs"))
  }
  for (const name of ["VitrinaColorSources", "CoverageGallery", "IconComparisonPanel"]) {
    assert.doesNotMatch(route(name), /\bfetch\(|\.json\(\)\s+as /u)
  }
})
