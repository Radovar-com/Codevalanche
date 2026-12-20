// Strengthening variant: delegates real checks; callable assert(...) stays unobserved.
// Method forwarding changes assert.ok === assert, while strict.ok === assert.ok stays true.
import * as normal from "node:assert"
import * as strict from "node:assert/strict"
import { AsyncLocalStorage } from "node:async_hooks"
import { createHash, randomUUID } from "node:crypto"
import { tracingChannel } from "node:diagnostics_channel"
import { writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import path from "node:path"
import { performance } from "node:perf_hooks"
import { DOM_CONDITION_CORE, emptyDomObservation, resolvePlaywrightCore, testEvidencePath } from "./exec.mjs"
import { readFileSync } from "node:fs"
import { tap } from "node:test/reporters"
import { terminalOutcomeStatus, testOutcomeMatchKey } from "./exec.mjs"

const directory = process.env.CODEVALANCHE_TEST_ASSERTION_OBSERVATIONS
// Opaque decimal identity preserves the reader's filename shape when Windows reuses a PID.
const artifactId = directory ? `${process.pid}${BigInt(`0x${randomUUID().replaceAll("-", "")}`)}` : null
const terminalRequested = process.env.CODEVALANCHE_TEST_OUTCOMES === "1"
// The reporter runs in the parent; only its test workers own assertion stores.
if (directory && (!terminalRequested || process.env.NODE_TEST_CONTEXT)) {
  const store = new AsyncLocalStorage()
  const cases = []
  const domObservation = emptyDomObservation()
  const channel = tracingChannel("node.test")
  const methods = new Set(["deepEqual", "deepStrictEqual", "doesNotMatch", "doesNotReject", "doesNotThrow", "equal", "fail", "ifError", "match", "notDeepEqual", "notDeepStrictEqual", "notEqual", "notStrictEqual", "ok", "partialDeepStrictEqual", "rejects", "strictEqual", "throws"])
  channel.start.bindStore(store, (data) => {
    const parent = store.getStore()
    if (data.type !== "test") return parent ?? null
    if (data.name === "<root>" || typeof data.file !== "string") return null
    const entry = {
      id: createHash("sha256").update(JSON.stringify([data.file, data.name, data.nesting, cases.length])).digest("hex"),
      parentId: parent?.id ?? null, nesting: data.nesting,
      file: testEvidencePath(data.file), retry: 0, status: "unknown", assertionCount: 0, domConditionCallCount: 0, completed: false,
      ...(terminalRequested ? { matchKey: testOutcomeMatchKey(testEvidencePath(data.file), createHash("sha256").update(data.name).digest("hex"), data.nesting) } : {}),
    }
    cases.push(entry)
    return entry
  })
  channel.error.subscribe((data) => { const entry = store.getStore(); if (data.type === "test" && entry) entry.status = "failed" })
  channel.end.subscribe((data) => { const entry = store.getStore(); if (data.type === "test" && entry) entry.completed = true })
  const proxies = new WeakMap()
  for (const namespace of [normal, strict]) {
    for (const [name, value] of Object.entries(namespace.default)) {
      if (!methods.has(name) || typeof value !== "function") continue
      if (!proxies.has(value)) proxies.set(value, new Proxy(value, { apply(target, receiver, args) {
        const entry = store.getStore()
        if (entry) entry.assertionCount += 1
        return Reflect.apply(target, receiver, args)
      } }))
      namespace.default[name] = proxies.get(value)
    }
  }
  syncBuiltinESMExports()
  if (process.env.CODEVALANCHE_TEST_DOM_CONDITIONS === "1") {
    const started = performance.now()
    domObservation.kind = "unsupported"
    try {
      const core = resolvePlaywrightCore()
      domObservation.core = { version: JSON.parse(readFileSync(core.manifestPath, "utf8")).version,
        manifestSha256: createHash("sha256").update(readFileSync(core.manifestPath)).digest("hex"),
        implementationSha256: createHash("sha256").update(readFileSync(core.implementationPath)).digest("hex") }
      if (domObservation.core.version !== DOM_CONDITION_CORE.version || domObservation.core.implementationSha256 !== DOM_CONDITION_CORE.implementationSha256) {
        domObservation.limits.push({ kind: "unsupported-core", caseId: null })
      } else {
        const { chromium } = await import("@playwright/test")
        const logger = { isEnabled: (name) => name === "api", log(name, _severity, message) {
          // Attempt evidence only. No raw logger data or Promise observer handlers.
          if (name !== "api" || message !== "=> page.waitForFunction started") return
          const row = store.getStore()
          if (row && !row.completed) row.domConditionCallCount += 1
        } }
        chromium.launch = new Proxy(chromium.launch, { apply(target, receiver, args) {
          const options = args[0]
          let plain = false, existingLogger = false
          try {
            existingLogger = options !== null && ["object", "function"].includes(typeof options) && "logger" in options
            plain = options === undefined || (options && [Object.prototype, null].includes(Object.getPrototypeOf(options))
              && Reflect.ownKeys(options).every((key) => { const descriptor = Object.getOwnPropertyDescriptor(options, key); return descriptor.enumerable && Object.hasOwn(descriptor, "value") }))
          } catch { /* Exotic options are delegated untouched. */ }
          if (!plain || existingLogger) {
            domObservation.limits.push({ kind: existingLogger ? "existing-caller-logger" : "unsupported-launch-options", caseId: store.getStore()?.id ?? null })
            return Reflect.apply(target, receiver, args)
          }
          return Reflect.apply(target, receiver, [{ ...options, logger }, ...args.slice(1)])
        } })
        domObservation.kind = "playwright-page-wait-api-start"
      }
    } catch { domObservation.limits.push({ kind: "unsupported-dom-import", caseId: null }) }
    domObservation.importDurationMs = performance.now() - started
  }
  process.on("exit", () => writeFileSync(path.join(directory, `${artifactId}.json`), `${JSON.stringify({ schema: terminalRequested ? "codevalanche.assertion-observation@4" : "codevalanche.assertion-observation@3", cases, domObservation })}\n`, { flag: "wx" }))
}

// Public reporter adapter: original events and all rendering stay with Node TAP.
export default async function* terminalTap(source) {
  const rows = []
  async function* observe() {
    let completed = false
    try {
      for await (const event of source) {
        const data = event.data
        if (["test:pass", "test:fail"].includes(event.type) && data.details?.type !== "suite") {
          const file = typeof data.file === "string" ? testEvidencePath(data.file) : null
          const nameSha256 = typeof data.name === "string" ? createHash("sha256").update(data.name).digest("hex") : null
          const row = { file, nameSha256, nesting: data.nesting, matchKey: testOutcomeMatchKey(file, nameSha256, data.nesting),
            event: event.type, testId: data.testId ?? null, testNumber: data.testNumber ?? null,
            skip: data.skip !== undefined, todo: data.todo !== undefined, expectFailure: data.expectFailure !== undefined,
            skipReasonSha256: typeof data.skip === "string" ? createHash("sha256").update(data.skip).digest("hex") : null,
            todoReasonSha256: typeof data.todo === "string" ? createHash("sha256").update(data.todo).digest("hex") : null,
            timeout: data.details?.error?.failureType === "testTimeoutFailure" }
          rows.push({ ...row, status: terminalOutcomeStatus(row) })
        }
        yield event
      }
      completed = true
    } finally {
      if (directory) writeFileSync(path.join(directory, `terminals-${artifactId}.json`), `${JSON.stringify({ schema: "codevalanche.test-outcomes@1", nodeVersion: process.version, completed, rows })}\n`, { flag: "wx" })
    }
  }
  yield* tap(observe())
}
