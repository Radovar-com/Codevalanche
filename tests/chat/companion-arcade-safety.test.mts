import assert from "node:assert/strict"
import test from "node:test"
import type { ArcadeAdmission } from "../../lib/contracts/arcade/hostContract.ts"
import type { AgentChatSubmitEntryPorts } from "../_helpers/agentChatSubmitFixture.mts"

const { createAgentChatSubmitFixture } = await import("../_helpers/agentChatSubmitFixture.mts")
const { parseAnyGame, exportAnyHtml, gameSchema, gameSchemaV2, loadEngineLocale } = await import("../../components/arcade/workshop/engine.ts")
const { makePrompt } = await import("../../components/arcade/workshop/collection.ts")

const game = { version: 1, title: "Forest walk", mechanic: "collect", theme: "forest", avatar: "fox", difficulty: 1, turns: 20,
  colors: ["#112233", "#445566", "#778899"], board: [".......", ".@.*...", ".......", ".......", ".......", ".......", "......."] }
const key = "sk-" + "proj-" + "Ab34".repeat(12)
const prompt = (idea: string, version: 1 | 2 = 1) => makePrompt({ version, idea, request: "ARCADE_BUILD_" + crypto.randomUUID(),
  conversation: "conv", started: 1, retry: false }, undefined, "ro", undefined, version)

async function ask(text: string, entry: Partial<AgentChatSubmitEntryPorts> = {}) {
  const sent: string[] = []
  const model = { id: "codex:fixture-model", modelChoice: { driverId: "codex", modelId: "fixture-model", connectionId: "fixture-account", harnessId: "codex" } }
  const { entryActions } = createAgentChatSubmitFixture({
    model: model as unknown as NonNullable<Parameters<typeof createAgentChatSubmitFixture>[0]>["model"],
    entry: { readFigmaContext: () => null, submitDraftAfterPermission: async input => { sent.push(input.draft.body); return true }, ...entry } as Partial<AgentChatSubmitEntryPorts>,
  })
  const request = { isCurrent: () => true, workspaceId: "ws", conversationId: "conv", prompt: text }
  const answer: ArcadeAdmission = await entryActions.handleRunAgentLoop.generateGame(
    request as Parameters<typeof entryActions.handleRunAgentLoop.generateGame>[0], null,
    undefined as unknown as Parameters<typeof entryActions.handleRunAgentLoop.generateGame>[2])
  return { answer, sent }
}

test("an ordinary game idea is sent, in both game formats", async () => {
  for (const version of [1, 2] as const) {
    const text = prompt("a robot that collects stars", version)
    const { answer, sent } = await ask(text)
    assert.equal(answer, "accepted")
    assert.deepEqual(sent, [text])
  }
})

test("a game idea that holds a key never leaves the app", async () => {
  const { answer, sent } = await ask(prompt("a robot " + key))
  assert.equal(answer, "refused")
  assert.deepEqual(sent, [])
})

test("the instructions sent with every game are not mistaken for a key", async () => {
  const { hasComposerSecret } = await import("../../app/studio/_components/composerSecretText.ts")
  assert.equal(hasComposerSecret(gameSchema), false)
  assert.equal(hasComposerSecret(gameSchemaV2), false)
})

test("an agent's game is only data: markup, links, extra fields and code are refused", () => {
  assert.equal(parseAnyGame(JSON.stringify(game)).title, "Forest walk")
  for (const change of [{ title: "<img src=x onerror=alert(1)>" }, { title: "https://example.com/a" }, { script: "alert(1)" },
    { theme: "javascript:alert(1)" }, { colors: ["url(//x)", "#445566", "#778899"] }, { board: ["<script>"] }, { version: 9 }]) {
    assert.throws(() => parseAnyGame(JSON.stringify({ ...game, ...change })), JSON.stringify(change))
  }
})

test("an exported game may not connect anywhere or load anything", async () => {
  await loadEngineLocale("en")
  const html = exportAnyHtml(parseAnyGame(JSON.stringify(game)), "en")
  const policy = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/i)?.[1] ?? ""
  assert.match(policy, /default-src 'none'/)
  assert.match(policy, /connect-src 'none'/)
  assert.doesNotMatch(policy, /unsafe-inline'?;? ?script|script-src[^;]*unsafe/)
  assert.doesNotMatch(html.replaceAll("http://www.w3.org/", ""), /https?:\/\//)
})
