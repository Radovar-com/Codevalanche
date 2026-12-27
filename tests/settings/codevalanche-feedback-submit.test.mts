import assert from "node:assert/strict"
import test from "node:test"
import { resolveFeedbackServiceOrigin } from "../../lib/codevalanche/session/codevalancheServiceOrigin.ts"
import { codevalancheFeedbackFailureKey } from "../../app/studio/settings/_components/feedback/codevalancheAccountFeedbackSend.ts"
import { submitCodevalancheFeedback } from "../../app/studio/settings/_components/feedback/codevalancheFeedbackSubmit.ts"

test("remote feedback rejects unconfigured, credential-bearing and insecure services", () => {
  for (const value of [undefined, "http://example.test", "https://user:password@example.test", "https://example.test/path"]) assert.equal(resolveFeedbackServiceOrigin(value), null)
  assert.equal(resolveFeedbackServiceOrigin("https://accounts.example.test/"), "https://accounts.example.test")
})
test("remote feedback requires reviewed consent before contacting the service", async () => {
  await assert.rejects(submitCodevalancheFeedback({ origin:"https://accounts.example.test", description:"Bug", category:"other", consent:false, platform:"web" }, async()=>{throw new Error("must not send")}), /review/)
})
test("remote feedback sends only explicit text context and omits cross-origin credentials", async () => {
  let sent: RequestInit | undefined
  const id = await submitCodevalancheFeedback({ origin:"https://accounts.example.test", description:" Bug ", category:"other", consent:true, platform:"windows" }, async (url, init) => {
    assert.equal(url, "https://accounts.example.test/api/codevalanche/accounts/feedback")
    sent=init
    return new Response(JSON.stringify({ok:true,id:"feedback-1"}))
  })
  assert.equal(id,"feedback-1")
  assert.equal(sent?.credentials,"omit")
  assert.equal(sent?.redirect,"error")
  assert.deepEqual(JSON.parse(String(sent?.body)),{description:"Bug",category:"other",platform:"windows",screen:"feedback",consent:true})
})
test("unsuccessful remote feedback is never reported as sent", async () => {
  await assert.rejects(submitCodevalancheFeedback({ origin:"https://accounts.example.test", description:"Bug", category:"other", consent:true, platform:"web" }, async()=>new Response(JSON.stringify({ok:false}), {status:503})), /unavailable/)
})

test("unanswered remote feedback is released at the send deadline without retransmission", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const attempts: RequestInit[] = []
  t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
    assert.equal(url, "https://accounts.example.test/api/codevalanche/accounts/feedback")
    attempts.push(init)
    if (attempts.length > 1) return Promise.resolve(Response.json({ ok: true, id: "feedback-fixture" }))
    return new Promise<Response>((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
    })
  })

  const draft = { origin: "https://accounts.example.test", description: "Synthetic feedback", category: "other",
    consent: true, platform: "windows" as const }
  const result = submitCodevalancheFeedback(draft).then(
    () => assert.fail("an unanswered send cannot be confirmed"),
    error => codevalancheFeedbackFailureKey(error),
  )

  t.mock.timers.tick(14_999)
  assert.equal(attempts[0].signal?.aborted ?? false, false)
  t.mock.timers.tick(1)
  assert.equal(attempts[0].signal?.reason?.code, "native_request_timeout")
  assert.equal(await result, "settings.feedback.serviceUnavailable")
  assert.equal(attempts.length, 1)

  assert.equal(await submitCodevalancheFeedback(draft), "feedback-fixture")
  assert.equal(attempts.length, 2)
  assert.equal(attempts[1].body, attempts[0].body)
  assert.equal(attempts[1].credentials, "omit")
})

const anonymous = { origin: "https://accounts.example.test", description: "Synthetic feedback", category: "other",
  consent: true, platform: "web" as const }

test("hosted feedback requires a consistent nonempty confirmation and never replays a malformed success", async () => {
  for (const body of [null, [], { ok: true, id: "  " }, { ok: true, id: null, delivery: "confirmed" },
    { ok: true, id: "a", reason: "invalid_fields" }, { ok: true, id: "a", error: "failed" },
    { ok: true, id: "a", delivery: "failed" }, { ok: false, id: "a" }, "{"]) {
    let count = 0
    await assert.rejects(submitCodevalancheFeedback(anonymous, async () => {
      count++
      return typeof body === "string" ? new Response(body) : Response.json(body)
    }), error => codevalancheFeedbackFailureKey(error) === "settings.feedback.notConfirmed")
    assert.equal(count, 1)
  }
})

test("only an unambiguous hosted refusal of the consent key permits a single legacy retry", async () => {
  for (const extra of [{}, { ok: false }]) {
    const attempts: RequestInit[] = []
    const result = await submitCodevalancheFeedback(anonymous, async (_, init) => {
      attempts.push(init!)
      return attempts.length === 1 ? Response.json({ reason: "invalid_fields", ...extra }, { status: 400 })
        : Response.json({ ok: true, id: "confirmed" })
    })
    assert.equal(result, "confirmed")
    assert.equal(attempts.length, 2)
    for (const item of attempts) assert.equal(item.credentials, "omit")
    assert.deepEqual(JSON.parse(String(attempts[0].body)), { ...JSON.parse(String(attempts[1].body)), consent: true })
    assert.ok(!("consent" in JSON.parse(String(attempts[1].body))))
  }
  for (const extra of [{ ok: true }, { ok: null }, { id: "confirmed" }, { delivery: "confirmed" }, { error: "other" }]) {
    let count = 0
    await assert.rejects(submitCodevalancheFeedback(anonymous, async () => {
      count++
      return Response.json({ reason: "invalid_fields", ...extra }, { status: 400 })
    }), error => codevalancheFeedbackFailureKey(error) === "settings.feedback.notAccepted")
    assert.equal(count, 1)
  }
})
