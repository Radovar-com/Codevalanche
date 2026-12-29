import assert from "node:assert/strict"
import path from "node:path"
import test from "node:test"
import { CODEVALANCHE_STUDIO_COMPOSER_SUBMIT_AFTER_ADOPT_KEY as sendKey } from "../../app/studio/_components/codevalancheStudioComposerFirstRun.ts"
import { readStoredComposerDraftState } from "../../app/studio/_components/containers/studioComposerDraftStorage.ts"
import { CodevalancheModelChoiceSchema } from "../../lib/codevalanche/workspace/codevalancheModelChoiceSchema.ts"
import { DRAFT_WORKSPACE_CONVERSATION_ID as conversationId } from "../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { REPO_ROOT, loadLocalModule } from "../components/codevalancheOnboardingCardFixture.mts"

const { seedCodevalancheOnboardingFirstTask } = loadLocalModule(
  path.join(REPO_ROOT, "app/studio/_components/onboarding/codevalancheOnboardingActions.ts"),
) as unknown as typeof import("../../app/studio/_components/onboarding/codevalancheOnboardingActions.ts")

function storage() {
  const entries = new Map<string, string>()
  return {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
    clear: () => entries.clear(),
    key: (i: number) => [...entries.keys()][i] ?? null,
    get length() { return entries.size },
  }
}

for (const state of ["saved", "unreadable", "left", "model", "empty"] as const) {
  test(`the guide waits for the project's New task after a restart (${state})`, async (t) => {
    const host = globalThis as Record<string, unknown>
    const before = host.window
    const sessionStorage = storage()
    host.window = Object.assign(new EventTarget(), { localStorage: storage(), sessionStorage })
    t.after(() => { if (before === undefined) delete host.window; else host.window = before })
    const workspaceId = "guide-" + state
    const subject = { tenantId: "test-tenant", userId: "test-user" }
    const prompt = "  Explain this project.\r\n"
    const reply = Promise.withResolvers<Response>()
    const requests: string[] = []
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      // Showing a refusal can also load the language preference.
      if (url === "/api/codevalanche-desktop/settings") return Response.json({ ok: false }, { status: 503 })
      requests.push((init?.method ?? "GET") + " " + url)
      return reply.promise
    })
    let current = true
    const input = {
      subject, workspaceId, prompt, isCurrent: () => current,
      modelBinding: {
        modelId: "creator-local:dense", catalogGeneration: "current",
        modelChoice: CodevalancheModelChoiceSchema.parse({
          driverId: "creator-local", modelId: "dense", connectionId: "local-A", harnessId: "codex",
        }),
      },
    }
    const local = () => readStoredComposerDraftState(subject, workspaceId, conversationId, "")
    assert.equal(local(), null)
    const started = seedCodevalancheOnboardingFirstTask(input)
    if (state === "left") current = false
    const saved = state === "saved" || state === "model" ? {
      body: state === "model" ? "" : "My own unfinished task\r\n", modelId: "creator-local:dense",
      references: [], updatedAt: "2026-01-01T00:00:00.000Z",
    } : null
    reply.resolve(state === "unreadable" ? Response.json({ ok: false }, { status: 503 }) : Response.json({
      ok: true, workspaceId, composerDrafts: saved ? { [conversationId]: saved } : {},
      draftRevision: saved ? "draft:previous" : null,
    }))
    const result = await started
    const starts = state === "empty" || state === "model"
    assert.equal(result.ok, starts)
    assert.equal(local()?.body ?? null, starts ? prompt : null)
    assert.equal(sessionStorage.getItem(sendKey) !== null, starts)
    if (!starts || requests.length) assert.deepEqual(requests, [`GET /api/codevalanche/workspaces/${workspaceId}/studio-ui-state?conversationId=${conversationId}`])
  })
}
