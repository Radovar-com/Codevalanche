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
