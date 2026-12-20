import "./_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import test from "node:test"

import { archiveCodevalancheStudioProjectChats } from "../app/studio/_components/codevalancheStudioProjectChatsArchive.ts"

/**
 * H-L2-10 — GREUTATE: „Archive chats” pe un proiect lanseaza TOATE cererile de arhivare in paralel (N conversatii = N PATCH simultane, fara plafon).
 *
 * `archiveCodevalancheStudioProjectChats` (codevalancheStudioProjectChatsArchive.ts:13-24): `Promise.allSettled(conversations.filter(...).map((conversation) => input.archiveConversation(conversation.id)))`.
 * Apelantul real (`handleArchiveProjectChats`, codevalancheStudioSidebarProjectActions.ts:156-171) paseaza `mutateConversation({ archived: true })` = un `fetch` PATCH catre
 * sidecar-ul local pentru fiecare conversatie, iar fiecare raspuns publica `codevalanche-conversations-changed` (useCodevalancheStudioSidebarConversations.ts:228-257: actualizare de stare + cache per eveniment).
 * Un proiect cu sute de conversatii produce o rafala de sute de cereri simultane (proxy-ul nativ are un plafon de 256 de conexiuni concurente — vezi NG-L4/MSR-4 din DEDUPE-INDEX: 1.773 de citiri in ~14 s au fost deja
 * o pana a resurselor). Aceeasi forma: `handleMarkProjectChatsRead` (Promise.all peste conversatiile necitite, :130-139).
 *
 * Comportament corect: concurenta limitata (un plafon mic, de ex. <= 8), cu aceeasi lista finala arhivata. Controlul: cu 4 conversatii toate sunt arhivate (rezultatul corect nu se schimba).
 *
 * Comanda: node --experimental-strip-types --experimental-specifier-resolution=node --experimental-test-module-mocks \
 *   --test --test-concurrency=1 tests/codevalanche-project-chat-archive-concurrency.test.mts
 */

async function run(count: number) {
  const conversations = Array.from({ length: count }, (_, index) => ({ id: `cwc_${index}` }))
  let inFlight = 0
  let maxInFlight = 0
  const archived: string[] = []
  const pendingResponses: Array<() => void> = []
  let requestsChanged = Promise.withResolvers<void>()
  let finished = false
  const archive = archiveCodevalancheStudioProjectChats({
    workspaceId: "cws_1",
    listConversations: async () => conversations,
    archiveConversation: async (conversationId) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      const response = Promise.withResolvers<void>()
      pendingResponses.push(response.resolve)
      requestsChanged.resolve()
      await response.promise
      archived.push(conversationId)
      inFlight -= 1
    },
  })
  const finish = () => {
    finished = true
    requestsChanged.resolve()
  }
  void archive.then(finish, finish)
  while (!finished) {
    await requestsChanged.promise
    requestsChanged = Promise.withResolvers<void>()
    // Keep each admitted batch in flight until the fixture releases its responses.
    for (const respond of pendingResponses.splice(0)) respond()
  }
  return { result: await archive, maxInFlight, archived }
}

test("control: toate conversatiile sunt arhivate (4 conversatii)", async () => {
  const { result, archived } = await run(4)
  assert.deepEqual(result, { archived: 4, failed: 0 })
  assert.equal(archived.length, 4)
})

test("500 de conversatii: concurenta cererilor de arhivare e limitata", async () => {
  const { result, maxInFlight, archived } = await run(500)
  assert.deepEqual(result, { archived: 500, failed: 0 }, "rezultatul final trebuie sa fie acelasi")
  assert.equal(archived.length, 500)
  assert.ok(maxInFlight <= 2, `${maxInFlight} cereri PATCH simultane pentru 500 de conversatii (plafon: 2)`)
})
