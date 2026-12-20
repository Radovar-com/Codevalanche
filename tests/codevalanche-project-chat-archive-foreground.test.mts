import "./_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import http from "node:http"
import type { AddressInfo } from "node:net"
import test from "node:test"

import { chromium } from "@playwright/test"

import { archiveCodevalancheStudioProjectChats, settleCodevalancheStudioProjectChatMutations } from "../app/studio/_components/codevalancheStudioProjectChatsArchive.ts"
import { DEFAULT_WORKSPACE_CONVERSATION_ID } from "../lib/codevalanche/workspace/workspaceConversationTypes.ts"

/**
 * H-L2-10: Chromium păstrează șase conexiuni HTTP/1.1 per host. „Stop” trebuie
 * să primească răspuns în mai puțin de 300 ms cu arhivări în curs, atât în
 * controlul cu patru cereri simultane, cât și cu funcția reală de arhivare.
 *
 * Comanda (sub heavy-lock): node --experimental-strip-types --experimental-specifier-resolution=node --experimental-test-module-mocks --test --test-concurrency=1 tests/codevalanche-project-chat-archive-foreground.test.mts
 */

const CONVERSATIONS = 300
const STOP_LIMIT_MS = 300

async function startServer() {
  const firstArchivePatch = Promise.withResolvers<void>()
  const stopArrived = Promise.withResolvers<void>()
  let inFlight = 0
  let maxInFlight = 0
  let patchesAtStop = 0
  const server = http.createServer((request, response) => {
    if (request.url === "/") {
      response.writeHead(200, { "content-type": "text/html" })
      response.end("<!doctype html><title>pool</title><body>pool</body>")
      return
    }
    if (request.url === "/stop") {
      patchesAtStop = inFlight
      maxInFlight = Math.max(maxInFlight, inFlight + 1)
      response.writeHead(200, { "content-type": "application/json" })
      response.end("{\"ok\":true}")
      stopArrived.resolve()
      return
    }
    if (request.method !== "PATCH" || !request.url?.startsWith("/conversations/")) {
      response.writeHead(404).end()
      return
    }
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    firstArchivePatch.resolve()
    // Keep the archive connections occupied until the foreground request arrives.
    void stopArrived.promise.then(() => {
      inFlight -= 1
      response.writeHead(200, { "content-type": "application/json" })
      response.end("{\"ok\":true}")
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  return {
    server,
    port,
    firstArchivePatch: firstArchivePatch.promise,
    maxInFlight: () => maxInFlight,
    patchesAtStop: () => patchesAtStop,
  }
}

const realArchiveSource = archiveCodevalancheStudioProjectChats.toString()
  .replace(/DEFAULT_WORKSPACE_CONVERSATION_ID/g, JSON.stringify(DEFAULT_WORKSPACE_CONVERSATION_ID))

async function measure(limit: number | null) {
  const { server, port, firstArchivePatch, maxInFlight, patchesAtStop } = await startServer()
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] }).catch((error: unknown) => {
    server.close()
    throw error
  })
  try {
    const page = await browser.newPage()
    await page.exposeFunction("waitForFirstArchivePatch", () => firstArchivePatch)
    await page.goto(`http://127.0.0.1:${port}/`)
    const result = await page.evaluate(async ({ count, limit: concurrency, source, mutationSource, stopLimitMs }) => {
      const { waitForFirstArchivePatch } = globalThis as typeof globalThis & {
        waitForFirstArchivePatch: () => Promise<void>
      }
      const settleCodevalancheStudioProjectChatMutations = (0, eval)(`(${mutationSource})`)
      const archiveConversation = (id: string) => fetch(`/conversations/${id}`, { method: "PATCH", body: "{\"archived\":true}" }).then((r) => r.text()).then(() => undefined)
      const conversations = Array.from({ length: count }, (_, index) => ({ id: `cwc_${index}` }))
      // eslint-disable-next-line no-eval
      const real = eval(`(${source})`) as (input: unknown) => Promise<unknown>
      const startedAt = performance.now()
      let burst: Promise<unknown>
      if (concurrency === null) {
        burst = real({ workspaceId: "cws_1", listConversations: async () => conversations, archiveConversation })
      } else {
        burst = (async () => {
          let next = 0
          await Promise.all(Array.from({ length: concurrency }, async () => {
            while (next < conversations.length) await archiveConversation(conversations[next++]!.id)
          }))
        })()
      }
      await waitForFirstArchivePatch()
      const stopStartedAt = performance.now()
      const stopDeadline = AbortSignal.timeout(stopLimitMs)
      await fetch("/stop", { method: "POST", signal: stopDeadline }).then((r) => r.text())
      const stopLatencyMs = performance.now() - stopStartedAt
      await burst
      return { stopLatencyMs: Math.round(stopLatencyMs), totalMs: Math.round(performance.now() - startedAt) }
    }, { count: CONVERSATIONS, limit, source: realArchiveSource, mutationSource: settleCodevalancheStudioProjectChatMutations.toString(), stopLimitMs: STOP_LIMIT_MS })
    assert.ok(patchesAtStop() > 0, "Stop trebuie să ajungă cât timp sunt arhivări în curs")
    return { ...result, serverMaxInFlight: maxInFlight() }
  } finally {
    await browser.close()
    server.close()
  }
}

test("control: arhivare cu concurenta limitata la 4 — „Stop” raspunde repede in timpul rafalei", async (t) => {
  const result = await measure(4)
  t.diagnostic(`control (concurenta 4): Stop ${result.stopLatencyMs} ms, rafala ${result.totalMs} ms, server max ${result.serverMaxInFlight} simultane`)
  assert.ok(result.stopLatencyMs < STOP_LIMIT_MS, `Stop a durat ${result.stopLatencyMs} ms cu concurenta limitata (server: max ${result.serverMaxInFlight} cereri simultane)`)
})

test("arhivarea celor 300 de conversatii nu face o cerere de prim-plan (Stop) sa astepte rafala", async (t) => {
  const result = await measure(null)
  t.diagnostic(`functia reala: Stop ${result.stopLatencyMs} ms, rafala ${result.totalMs} ms, server max ${result.serverMaxInFlight} simultane`)
  assert.ok(
    result.stopLatencyMs < STOP_LIMIT_MS,
    `„Stop” lansat în timpul rafalei a asteptat ${result.stopLatencyMs} ms (rafala: ${result.totalMs} ms; serverul a vazut cel mult ${result.serverMaxInFlight} cereri simultane: restul asteapta in coada de 6 conexiuni a browserului)`,
  )
})
