import assert from "node:assert/strict"
import test from "node:test"
import { boundaryModel } from "../../scripts/contracts/boundary-program.mjs"
import { verifyReplies } from "../../scripts/contracts/operation-replies.mjs"

const goals = "/api/codevalanche/workspaces/:param/goals", contract = "lib/generated/contracts/goals.ts"
const route = (method, path) => ({ id: method + " " + path, transport: "http", path })
const files = {
  [contract]: [
    "export const LIMIT = 20",
    "export const wire = { Goal: { safeParse: (body: unknown) => ({ success: true, data: body }) } }",
    "export function readGoals(body: unknown) { return wire.Goal.safeParse(body).data }",
    "export function readUnrelated(body: unknown) { return body }",
  ].join("\n"),
  "lib/goals.ts": [
    'import { readGoals } from "./generated/contracts/goals.ts"',
    "export async function loadGoals(id: string) {",
    "  return readGoals(await (await fetch(`/api/codevalanche/workspaces/${id}/goals`)).json())",
    "}",
    'const under = (id: string, leaf: string) => ["", "api", id, leaf].join("/")',
    'export async function loadPieces(id: string) { return readGoals(await (await fetch(under(id, "pieces"))).json()) }',
    "export function readByHand(body: unknown) { return body }",
  ].join("\n"),
}
const model = boundaryModel(process.cwd(), files)
const one = (row, operation = route("GET", goals)) => verifyReplies([operation], row === undefined ? {} : { [operation.id]: row }, model)

test("a reader the caller of the route uses is accepted, on its own or through the client", () => {
  assert.deepEqual(one(contract + "#readGoals"), [])
  assert.deepEqual(one(contract + "#wire.Goal"), [])
  assert.deepEqual(one("lib/goals.ts#loadGoals"), [])
  assert.deepEqual(one({ none: "Read only by the phone bridge, in Rust." }), [])
})

test("a new route without a declaration stops, and so does a declaration without its route", () => {
  assert.match(one(undefined)[0], /no reply declaration/)
  assert.match(verifyReplies([], { "GET /gone": contract + "#readGoals" }, model)[0], /Rust no longer offers it/)
})

test("a wrong reader stops", () => {
  assert.match(one(contract + "#readMissing")[0], /reader not found/)
  assert.match(one(contract + "#wire.Missing")[0], /not a reader of replies/)
  assert.match(one(contract + "#LIMIT")[0], /not a reader of replies/)
  assert.match(one(contract + "#readUnrelated")[0], /do not reach the reader/)
  assert.match(one("lib/goals.ts#readByHand")[0], /does not use a generated contract/)
  assert.match(one({ none: "no" })[0], /written reason/)
  assert.match(one("signature")[0], /host signature does not state/)
})

test("a caller that assembles the address is named, and has to write its last part", () => {
  const pieces = route("GET", "/api/codevalanche/workspaces/:param/pieces"), reader = contract + "#readGoals"
  assert.match(one(reader, pieces)[0], /name the caller/)
  assert.deepEqual(one({ reader, caller: "lib/goals.ts#loadPieces" }, pieces), [])
  assert.match(one({ reader, caller: "lib/goals.ts#loadGoals" }, pieces)[0], /does not assemble/)
})

test("a shell command is called through its bridge method, and a request builder calls its one route", () => {
  const device = "lib/generated/contracts/device.ts", builders = "lib/generated/contracts/workspace-routes/index.ts"
  const program = boundaryModel(process.cwd(), {
    [contract]: files[contract],
    [device]: "export function isEnabled(body: unknown): body is true { return body === true }",
    [builders]: `export const goalsRequests = { GET: () => ({ path: "${goals}" }) }\nexport const table = ["${goals}"]`,
    "lib/device.ts": [
      'import { isEnabled } from "./generated/contracts/device.ts"',
      "type Bridge = { enable(): Promise<unknown>; disable(): Promise<unknown> }",
      "export async function enable(bridge: Bridge) { return isEnabled(await bridge.enable()) }",
    ].join("\n"),
    "lib/built.ts": [
      'import { readGoals } from "./generated/contracts/goals.ts"',
      'import { goalsRequests } from "./generated/contracts/workspace-routes/index.ts"',
      "export async function loadBuilt() { return readGoals(await (await fetch(goalsRequests.GET().path)).json()) }",
    ].join("\n"),
  })
  const command = method => ({ id: "tauri:device_" + method, transport: "tauri", methodName: "device." + method })
  const row = { reader: device + "#isEnabled", caller: "lib/device.ts#enable" }
  assert.deepEqual(verifyReplies([command("enable")], { "tauri:device_enable": row }, program), [])
  assert.match(verifyReplies([command("disable")], { "tauri:device_disable": row }, program)[0], /does not assemble/)
  // A command the typed host list does not name, and an event, go through the same bridge.
  const untyped = { ...command("enable"), id: "tauri:enable", methodName: null }
  assert.deepEqual(verifyReplies([untyped], { "tauri:enable": row }, program), [])
  assert.match(verifyReplies([{ ...untyped, id: "tauri:disable_all" }], { "tauri:disable_all": row }, program)[0], /does not assemble/)
  const event = method => ({ id: "event:device", transport: "subscription", methodName: "device." + method })
  assert.deepEqual(verifyReplies([event("enable")], { "event:device": row }, program), [])
  assert.match(verifyReplies([event("disable")], { "event:device": row }, program)[0], /does not assemble/)
  assert.deepEqual(verifyReplies([route("GET", goals)], { ["GET " + goals]: contract + "#readGoals" }, program), [])
})
