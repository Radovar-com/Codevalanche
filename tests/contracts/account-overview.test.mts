import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { withEnv } from "../_helpers/sessionTestHelpers.mts"
import { readAccountOverview } from "../../lib/generated/contracts/account-links.ts"
import { readDesktopAccountSignalContext } from "../../lib/codevalanche/session/codevalancheDesktopAccountSignalsClient.ts"
import { refreshCodevalancheSession, resetCodevalancheSessionStoreForTesting } from "../../lib/codevalanche/session/codevalancheSessionStore.ts"

type Fields = Record<string, unknown>
const recorded = JSON.parse(readFileSync(new URL("../fixtures/fn7-l7b/accounts-node.json", import.meta.url), "utf8")) as
  { cases: { steps?: { expected?: { body?: unknown } }[] }[] }
const replies = recorded.cases.flatMap(item => item.steps ?? []).map(step => step.expected?.body)
  .filter((body): body is string => typeof body === "string" && body.includes('"principal"')).map(body => JSON.parse(body) as Fields)
const whole = replies.find(reply => reply.deletion)!

/** Every object in a reply, with the way to it. */
function objects(value: unknown, at = "reply"): [string, Fields][] {
  if (Array.isArray(value)) return value.flatMap((item, index) => objects(item, `${at}.${index}`))
  if (!value || typeof value !== "object") return []
  return [[at, value as Fields], ...Object.entries(value).flatMap(([key, item]) => objects(item, `${at}.${key}`))]
}

test("the account page reads every recorded overview whole", () => {
  assert.ok(replies.length >= 20)
  for (const reply of replies) assert.deepEqual(readAccountOverview(reply), reply)
})

test("a field a newer engine adds is left out, anywhere in the overview", () => {
  const newer = structuredClone(whole)
  for (const [, fields] of objects(newer)) fields.addedLater = { any: 1 }
  assert.deepEqual(readAccountOverview(newer), whole)
})

test("an overview without one of its fields is refused, never shown in part", () => {
  let removed = 0
  for (const [index, [at, fields]] of objects(whole).entries()) {
    for (const key of Object.keys(fields)) {
      const partial = structuredClone(whole)
      delete objects(partial)[index]![1][key]
      assert.equal(readAccountOverview(partial), null, `${at}.${key}`)
      removed++
    }
  }
  assert.ok(removed > 40)
  for (const value of [null, [], "text", {}, { ...whole, ok: "true" }, { ...whole, backend: "another" }]) assert.equal(readAccountOverview(value), null)
})

test("the consent choice is taken only from an overview that can be read whole", t => withEnv({ CODEVALANCHE_ACCOUNT_V2_ENABLED: "1" }, async () => {
  const user = (whole.user as Fields).id as string
  const fetchBefore = globalThis.fetch
  resetCodevalancheSessionStoreForTesting()
  t.after(() => {
    globalThis.fetch = fetchBefore
    resetCodevalancheSessionStoreForTesting()
  })
  globalThis.fetch = async () => Response.json({ ok: true, session: { tenantId: "t", userId: user, authProvider: "x", identitySource: "supabase-account", sourceVersion: "v1" } })
  await refreshCodevalancheSession()
  const read = (body: unknown) => readDesktopAccountSignalContext(user, async () => Response.json(body), { detailed: true })
  const { consentGeneration, ...unknownChoice } = whole
  assert.equal(consentGeneration, 2)
  assert.equal((await read(unknownChoice)).state, "retryable")
  const ready = await read({ ...whole, addedLater: 1 })
  assert.equal(ready.state, "ready")
  assert.deepEqual(ready.state === "ready" && [ready.context.analyticsConsent, ready.context.consentGeneration], [false, 2])
  assert.equal((await read({ ok: true, backend: "legacy-oidc" })).state, "unconfigured")
}))
