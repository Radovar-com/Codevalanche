import assert from "node:assert/strict"
import test from "node:test"
import { inspectBoundaryFixture } from "../../scripts/contracts/check-boundary.mjs"

const files = {
  "lib/generated/contracts/agent-message/index.ts": [
    'export const agentMessageRoutes = {',
    '  "runs.approve": { path: (run: string) => "/api/codevalanche-desktop/agent/runs/" + run + "/approve" },',
    '  "runs.question": { path: (run: string) => "/api/codevalanche-desktop/agent/runs/" + run + "/question" },',
    '  "runs.cancel": { path: (run: string) => "/api/codevalanche-desktop/agent/runs/" + run + "/cancel" },',
    '} as const',
    'export type AgentMessageRequests = {',
    '  "runs.approve": {approvalId: string; scope: string; grant: "auto" | "deny"},',
    '  "runs.question": {id: string; answers: string[]},',
    '  "runs.cancel": {id: string; pressedAt?: string},',
    '}',
  ].join("\n"),
  "lib/agent/codevalancheAgentMessage.generated.ts": [
    'export type AgentMessageResponses = {',
    '  "runs.approve": {ok: boolean; delivered?: boolean},',
    '  "runs.question": {ok: boolean; requestId: string},',
    '  "runs.cancel": {ok: boolean; stoppedRunId?: string},',
    '}',
  ].join("\n"),
  "lib/generated/contracts/agent-actions/index.ts": [
    'import {z} from "zod"',
    'const schema = z.object({ok:z.boolean()})',
    'function inspect<T>(shape: z.ZodType<T>, body: unknown) { return shape.safeParse(body) }',
    'async function read(response: Response, decode: (body:unknown) => unknown) {',
    '  let payload: unknown',
    '  try {payload = await response.json()} catch {payload = null}',
    '  return decode(payload)',
    '}',
    'export const readValidated = (r: Response) => read(r, body => inspect(schema, body))',
    'export const operationContracts = {"runs.approve":{},"runs.question":{},"runs.cancel":{}}',
    'export const approveRun = async () => ({ok:true})',
    'export async function answerQuestion() { return {ok:true,requestId:"q"} }',
    'export const cancelRun = { prepare() {return {path:"url"}}, async read() { return {ok:true} } }',
  ].join("\n"),
  "lib/generated/contracts/workspace-routes/index.ts": 'const CODEVALANCHE_ROUTES = ["/api/codevalanche-desktop/agent/runs/:param/approve", "/api/codevalanche-desktop/agent/runs/:param/cancel"] as const',
  "lib/reexport.ts": [
    'export {approveRun as yes} from "./generated/contracts/agent-actions/index.ts"',
    'export {agentMessageRoutes as paths} from "./generated/contracts/agent-message/index.ts"',
  ].join("\n"),
  "app/actions.ts": [
    'import {yes as permit} from "../lib/reexport.ts"',
    'import * as actual from "../lib/generated/contracts/agent-actions/index.ts"',
    'const ask = actual.answerQuestion',
    'export const send = async () => [await permit(), await ask(), actual.cancelRun.prepare(), await actual.cancelRun.read()]',
    'type Derived = import("../lib/generated/contracts/agent-message/index.ts").AgentMessageRequests["runs.approve"]',
    'const fetch = (a: string) => String(a)',
    'export const local = fetch("local")',
    'export const staticResponse = Response.json({value: true})',
    '// const lie = (await res.json()) as Wire',
  ].join("\n"),
}
const mutations: Record<string, string> = {
  "app/direct.ts": [
    'import {paths as all} from "../lib/reexport.ts"',
    'const alias = all',
    'const key = "runs." + "approve"',
    'const endpoint = alias[key as "runs.approve"]',
    'const send = globalThis.fetch.bind(globalThis)',
    'export async function direct() {',
    '  const r = await send(endpoint.path("id"))',
    '  const payload = await r.json().catch(() => null)',
    '  return (payload as unknown) as {ok: boolean}',
    '}',
  ].join("\n"),
  "app/destructure.ts": [
    'const {fetch: send} = window',
    'const url = "/api/codevalanche-desktop/agent/" + "runs/id/question"',
    'export async function legacy() {',
    '  const response = await send(url)',
    '  const {json: decode} = response',
    '  const data: {ok: boolean} = await decode.call(response)',
    '  return data',
    '}',
  ].join("\n"),
  "app/parser.ts": [
    'export async function parseWire(response: Response) {',
    '  return (await response.json()) as {ok: boolean}',
    '}',
  ].join("\n"),
  "app/stop.ts": [
    'import {parseWire} from "./parser.ts"',
    'import {paths} from "../lib/reexport.ts"',
    'const prepare = (id: string) => ({path:paths["runs.cancel"].path(id)})',
    'export async function stop() {',
    '  const prepared = prepare("id")',
    '  return parseWire(await window["fetch"](prepared.path))',
    '}',
  ].join("\n"),
  "app/indirect.ts": [
    'const leaf = "approve"',
    'const route = (id: string) => ' + '\x60/api/codevalanche-desktop/agent/runs/\x24{id}/\x24{leaf}\x60',
    'let send: typeof fetch',
    'send = fetch',
    'export async function call() {',
    '  const res = await send(route("id"))',
    '  const parse = JSON.parse',
    '  return parse(await res.text()) as {ok:boolean}',
    '}',
  ].join("\n"),
  "app/callback.ts": [
    'export const read = (response: Response) => response.json().then(data => data as {ok:boolean})',
    'export async function typed(response: Response): Promise<{ok:boolean}> { return response.json() }',
    'export async function untyped(response: Response) { return (await response.json()).ok }',
    'export async function opaque(response: Response): Promise<unknown> { return response.json() as unknown }',
  ].join("\n"),
  "app/copies.ts": [
    'export interface Copy {scope: string; grant: "deny" | "auto"; approvalId: string}',
    'export type Different = {stoppedRunId?: number; ok: boolean}',
  ].join("\n"),
  "app/recast.ts": [
    'import {yes} from "../lib/reexport.ts"',
    'const alias = yes',
    'export async function recast() { const data = await alias(); return data as {ok: true; added: number} }',
  ].join("\n"),
  "app/namespace.ts": [
    'import * as actual from "../lib/generated/contracts/agent-message/index.ts"',
    'const {agentMessageRoutes: catalog} = actual',
    'const {"runs.question": selected} = catalog',
    'const {fetch: ask} = globalThis',
    'export const issue = () => ask(selected.path("id"))',
  ].join("\n"),
  "app/escaped.ts": [
    'import {operationContracts as metadata} from "../lib/generated/contracts/agent-actions/index.ts"',
    'const action = metadata["runs.cancel"]',
    'export const issue = () => window["fe"+"tch"]((action as any).path)',
  ].join("\n"),
  "app/request.ts": [
    'import {yes} from "../lib/reexport.ts"',
    'const input = {} as any',
    'export const requested = () => yes("run", input)',
  ].join("\n"),
  "app/reply.ts": [
    'import type {AgentMessageResponses as Reply} from "../lib/agent/codevalancheAgentMessage.generated.ts"',
    'type Alias = Reply["runs.cancel"]',
    'export const cast = (v: unknown) => v as Partial<Alias>',
  ].join("\n"),
  "app/unknown.ts": [
    'import {paths} from "../lib/reexport.ts"',
    'export function unresolved(key: keyof typeof paths) { return paths[key] }',
  ].join("\n"),
}
type Row = {file: string; ids: string[]; classification?: string}
const base = inspectBoundaryFixture(files)
const report = inspectBoundaryFixture({ ...files, ...mutations })

test("action guard accepts generated calls, symbol aliases, split Stop and derived types", () => {
  assert.deepEqual(base.compilerIssues, [])
  assert.deepEqual(base.contract, [])
  assert.deepEqual(base.pilot.problems, [])
  assert.deepEqual(base.manual, [])
  assert.deepEqual(base.reads.map((row: Row) => row.classification), ["validated"])
  assert.deepEqual(base.duplicateCandidates, [])
  assert.equal(base.actions.length, 4)
})

test("manual dispatches remain linked to the operation through aliases and helpers", () => {
  for (const [file, operation] of [["direct", "approve"], ["destructure", "question"], ["stop", "cancel"], ["indirect", "approve"], ["namespace", "question"], ["escaped", "cancel"]]) {
    const row = report.manual.find((item: Row) => item.file === "app/" + file + ".ts")
    assert.ok(row, file)
    assert.ok(row.ids.includes("runs." + operation), file + " " + JSON.stringify(row))
  }
  assert.ok(report.pilot.problems.some((item: {reason:string}) => item.reason === "manual-transport"))
  assert.ok(report.actions.find((item: Row) => item.file === "app/request.ts").findings.some((item: {kind:string}) => item.kind === "request-assertion"))
  assert.ok(report.rawCasts.some((item: Row) => item.file === "app/reply.ts" && item.ids.includes("runs.cancel")))
  assert.ok(report.routes.some((item: Row) => item.file === "app/unknown.ts" && item.ids.length === 3))
})

test("casts, typed use, callbacks, a separate parser and unproven reads stay distinct", () => {
  for (const file of ["direct", "destructure", "indirect", "parser"]) {
    const row = report.reads.find((item: Row) => item.file === "app/" + file + ".ts")
    assert.equal(row?.classification, "assumption", file + " " + JSON.stringify(row))
  }
  assert.ok(report.reads.find((row: Row) => row.file === "app/parser.ts").ids.includes("runs.cancel"))
  const callbacks = report.reads.filter((item: Row) => item.file === "app/callback.ts")
  assert.deepEqual(callbacks.map((row: Row) => row.classification), ["assumption", "assumption", "unchecked", "unresolved"])
  assert.ok(report.actions.find((item: Row) => item.file === "app/recast.ts").findings.length)
})

test("a manual declaration with reordered or changed fields is not a generated reference", () => {
  const copies = report.duplicateCandidates.filter((item: {file:string}) => item.file === "app/copies.ts")
  assert.equal(copies.length, 2)
  assert.equal(copies[0].owners[0].comparison, "same-fields-assignable")
  assert.equal(copies[1].owners[0].comparison, "same-fields-different-types")
  assert.ok(report.pilot.problems.some((item: {reason:string}) => item.reason === "duplicate"))
})

test("a local namesake cannot satisfy missing generated usage, even if it has the same signature", () => {
  const missing = inspectBoundaryFixture({ ...files, "app/actions.ts": "const approveRun = async () => ({ok: true}); approveRun()" })
  assert.equal(missing.actions.length, 0)
  assert.equal(missing.contract.filter((item: {reason:string}) => item.reason === "unused-operation").length, 3)
  assert.ok(missing.pilot.problems.length > 0)
})

test("Stop requires both phases, even when a different parser still returns a plausible value", () => {
  const damaged = inspectBoundaryFixture({
    ...files,
    "app/actions.ts": files["app/actions.ts"].replace("await actual.cancelRun.read()", "{ok:true}"),
  })
  assert.ok(damaged.contract.some((item: {reason:string}) => item.reason === "incomplete-split"))
})

test("an isolated manual request is refused while the generated application remains wired", () => {
  const damaged = inspectBoundaryFixture({
    ...files,
    "lib/extra.ts": [
      'const path = "/api/codevalanche-desktop/" + "agent/runs/99/" + "approve"',
      'const ask = window.fetch',
      'export const leak = () => ask(path)',
    ].join("\n"),
  })
  assert.deepEqual(damaged.contract, [])
  assert.deepEqual(damaged.pilot.problems, [{reason:"manual-transport",count:1}])
})

test("a raw cast in the generated decoder cannot claim runtime validation", () => {
  const name = "lib/generated/contracts/agent-actions/index.ts"
  const damaged = inspectBoundaryFixture({ ...files, [name]: files[name].replace("return decode(payload)", "return payload as {ok: boolean}") })
  assert.ok(damaged.pilot.problems.some((item: {reason:string}) => item.reason === "raw-read"))
  assert.ok(damaged.contract.some((item: {reason:string}) => item.reason === "missing-validated-json"))
})

test("a shared transport does not attribute another request to the pilot", () => {
  const mixed = inspectBoundaryFixture({
    ...files,
    "app/transport.ts": [
      'const transport = (path: string) => fetch(path)',
      'export const approve = () => transport("/api/codevalanche-desktop/agent/runs/R/approve")',
      'export async function unrelated(path: string) {',
      '  const r = await transport(path)',
      '  return await r.json() as {file:string}',
      '}',
      'export async function direct() {',
      '  const r = await transport("/api/codevalanche-desktop/agent/runs/R/question")',
      '  const {json: decode} = r',
      '  return await decode.call(r) as {file:string}',
      '}',
    ].join("\n"),
  })
  const raw = mixed.reads.filter((item: Row) => item.file === "app/transport.ts")
  assert.equal(raw.length, 2)
  assert.deepEqual(raw[0].ids, [])
  assert.deepEqual(raw[1].ids, ["runs.question"])
  assert.equal(mixed.global.unassignedReads.sites, 1)
  assert.ok(mixed.pilot.problems.some((item: {reason:string}) => item.reason === "raw-read"))
})
