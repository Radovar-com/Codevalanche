import "../_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

/**
 * H-L2-12 — poarta live de release `npm run regression:api` (scripts/api-release-regression.mjs) mai cere o ruta stearsa odata cu functia Skills (`b562892d0`, 1 oct 10:44).
 *
 * `scripts/api-release-regression.mjs:127-135`: „skills refuses without a workspace root” cheama `GET /api/codevalanche-desktop/skills` si cere `400 workspace_root_required`. Ruta
 * `app/api/codevalanche-desktop/skills/route.ts` (87 de linii) a fost stearsa; un server real raspunde 404 (nu 400), deci verificarea pica prin constructie la fiecare rulare a portii.
 * Testul ruleaza STATIC (fara server): extrage fiecare cale `/api/...` pe care o apeleaza scriptul si verifica ca exista un fisier `route.ts` care o serveste (segmentele `[param]` potrivesc orice).
 * Controale: caile care exista (providers/status, models, workspaces, conversations) sunt gasite — aparatul de masura functioneaza.
 *
 * Comanda: node --experimental-strip-types --experimental-specifier-resolution=node --experimental-test-module-mocks \
 *   --test --test-concurrency=1 tests/updates/codevalanche-api-release-route-liveness.test.mts
 */

const root = path.resolve(import.meta.dirname, "../..")
const apiRoot = path.join(root, "app", "api")
const script = fs.readFileSync(path.join(root, "scripts", "api-release-regression.mjs"), "utf8")

function routeFileExists(directory: string, segments: readonly string[]): boolean {
  if (segments.length === 0) return ["route.ts", "route.tsx", "route.js", "route.mts"].some((name) => fs.existsSync(path.join(directory, name)))
  const [head, ...rest] = segments
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  } catch {
    return false
  }
  for (const entry of entries) {
    const name = entry.name
    if (name === head && routeFileExists(path.join(directory, name), rest)) return true
    if (/^\(.+\)$/.test(name) && routeFileExists(path.join(directory, name), segments)) return true
    if (/^\[\[?\.\.\.[^\]]+\]\]?$/.test(name)) {
      if (["route.ts", "route.tsx", "route.js", "route.mts"].some((file) => fs.existsSync(path.join(directory, name, file)))) return true
      continue
    }
    if (/^\[[^\].]+\]$/.test(name) && routeFileExists(path.join(directory, name), rest)) return true
  }
  return false
}

const calls = [...script.matchAll(/call\(\s*"(GET|POST|PUT|PATCH|DELETE)"\s*,\s*(["'`])(\/api\/[^"'`]*)\2/g)].map((match) => {
  // Verificatorul care urmeaza apelului, pana la urmatorul `await check(`: `refusedAnyhow` accepta orice 4xx, deci un 404 il satisface.
  const after = script.slice((match.index ?? 0) + match[0].length)
  const verifier = after.slice(0, Math.max(0, after.indexOf("await check(")) || 400)
  return {
    method: match[1]!,
    route: match[3]!.replace(/\$\{[^}]*\}/g, "x").replace(/\?.*$/, ""),
    raw: match[3]!,
    acceptsAnyRefusal: /refusedAnyhow/.test(verifier),
  }
})

test("aparat: scriptul are apeluri `call(...)` si cel putin 15 se rezolva la un fisier route.ts", () => {
  assert.ok(calls.length >= 15, `doar ${calls.length} apeluri extrase`)
  const resolved = calls.filter((call) => routeFileExists(apiRoot, call.route.replace(/^\/api\//, "").split("/").filter(Boolean)))
  assert.ok(resolved.length >= 15, `doar ${resolved.length} din ${calls.length} se rezolva`)
})

for (const known of ["/api/codevalanche-desktop/providers/status", "/api/codevalanche-desktop/models", "/api/codevalanche/workspaces", "/api/codevalanche/workspaces/x/conversations"]) {
  test(`control: ruta ${known} exista`, () => {
    assert.ok(routeFileExists(apiRoot, known.replace(/^\/api\//, "").split("/")), `lipseste ${known}`)
  })
}

test("fiecare ruta apelata de scriptul portii de release, a carei verificare NU accepta un 404, are un fisier route.ts", () => {
  const missing = [...new Set(calls
    .filter((call) => !routeFileExists(apiRoot, call.route.replace(/^\/api\//, "").split("/").filter(Boolean)))
    .map((call) => `${call.method} ${call.raw}`))]
  assert.deepEqual(missing, [], `rute apelate de scripts/api-release-regression.mjs fara fisier route.ts, cu o verificare care cere alt raspuns decat 404: ${missing.join(", ")}`)
})

test("informativ (nu pica): verificari care trec doar pentru ca un 404 conteaza ca „refuz” (ruta nu exista)", (t) => {
  const accidental = [...new Set(calls
    .filter((call) => call.acceptsAnyRefusal)
    .filter((call) => !routeFileExists(apiRoot, call.route.replace(/^\/api\//, "").split("/").filter(Boolean)))
    .map((call) => `${call.method} ${call.raw}`))]
  t.diagnostic(`verificari satisfacute de un 404: ${JSON.stringify(accidental)}`)
})
