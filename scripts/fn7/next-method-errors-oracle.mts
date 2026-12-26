// L7c: what the app router answers for a method a route does not export, for
// the native owners in desktop/native/rust/codevalanche-ai-connections/src/next_methods.rs.
//
// Runs Next's real `autoImplementMethods` and its real `isHTTPMethod` (the two
// pieces `AppRouteRouteModule.resolveHandler` composes) over a set of exported
// methods, for every standard method and for tokens that are not methods. For
// each case this writes the status, the Allow header and the body bytes, or
// which exported handler answered instead.
//
//   node --experimental-strip-types scripts/fn7/next-method-errors-oracle.mts [--check]
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const base = "next/dist/server"
const { autoImplementMethods } = require(`${base}/route-modules/app-route/helpers/auto-implement-methods.js`)
const { isHTTPMethod, HTTP_METHODS } = require(`${base}/web/http.js`)

assert.equal(process.version, "v24.24.0")
const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../tests/fixtures/fn7-l7c/next-method-errors-node.json")

const EXPORTED = [["GET"], ["POST"], ["GET", "POST"], ["POST", "DELETE"], ["GET", "POST", "DELETE"], ["GET", "HEAD"], ["OPTIONS", "POST"], ["PUT"], ["PATCH", "GET"]]
const TOKENS = [...HTTP_METHODS, "get", "PROPFIND", ""]

const cases: unknown[] = []
for (const exported of EXPORTED) {
  const handlers: Record<string, () => Response> = {}
  for (const name of exported) handlers[name] = () => new Response(`handler:${name}`, { status: 200 })
  const resolved = autoImplementMethods(handlers)
  for (const method of TOKENS) {
    const handler = isHTTPMethod(method) ? resolved[method] : () => new Response(null, { status: 400 })
    const response = await handler()
    cases.push({
      exported, method, status: response.status,
      allow: response.headers.get("allow"),
      headerNames: [...response.headers.keys()].sort(),
      body: await response.text(),
    })
  }
}
const text = JSON.stringify({ methods: HTTP_METHODS, cases }, null, 2) + "\n"
if (process.argv.includes("--check")) {
  assert.equal(fs.readFileSync(OUT, "utf8"), text, "next-method-errors-node.json is stale")
  console.log("fixture is current")
} else {
  fs.writeFileSync(OUT, text)
  console.log(`wrote ${cases.length} cases`)
}
