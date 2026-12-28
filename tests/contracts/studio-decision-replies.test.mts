import assert from "node:assert/strict"
import test from "node:test"
import { isConnectedBrowserReply, isCustodyAnswered, isCustodyCard } from "../../lib/generated/contracts/studio-decision-replies.ts"

const card = { tenantId: "t", userId: "u", workspaceId: "w", conversationId: "c", runId: "r", agent: "Site assistant",
  requestId: "first", url: "https://deploy.example.org/release", purpose: "Publish", status: "waiting" }
const session = { profile: "p", session: "s", ready: true, running: false, pending: false, login: false,
  steps: [["tab_open", "done"], ["click", "working"]], imageId: null, image: null }

test("a key card is read only in the shape the app sends", () => {
  assert.equal(isCustodyCard(card), true)
  for (const wrong of [null, undefined, [], { ...card, status: "sent" }, { ...card, secret: "x" }, { ...card, url: 1 },
    Object.fromEntries(Object.entries(card).filter(([key]) => key !== "runId"))]) assert.equal(isCustodyCard(wrong), false)
  assert.deepEqual([true, false, null, 1, "true"].map(isCustodyAnswered), [true, true, false, false, false])
})

test("the connected browser answers with one of its five replies", () => {
  const browsers = [{ browser: "chrome", detected: true, installed: false, diagnostic: "browser_host_missing" }]
  const profiles = [{ browser: "edge", profile: "p" }]
  const image = { mimeType: "image/png", dataBase64: "AA==" }
  for (const reply of [{ ok: true }, { ok: false, error: "stopped" }, { ok: true, path: "C:/extension" }, { ok: true, active: null },
    { ok: true, active: session }, { ok: true, active: { ...session, imageId: "i", image } }, { ok: true, browsers, profiles }]) {
    assert.equal(isConnectedBrowserReply(reply), true, JSON.stringify(reply))
  }
  for (const reply of [undefined, null, {}, { ok: "true" }, { ok: false }, { ok: true, error: "x" }, { ok: true, browsers },
    { ok: true, active: { ...session, steps: [["click", "guessed"]] } }, { ok: true, active: { ...session, token: "x" } },
    { ok: true, browsers: [{ ...browsers[0], browser: "other" }], profiles }]) {
    assert.equal(isConnectedBrowserReply(reply), false, JSON.stringify(reply))
  }
})
