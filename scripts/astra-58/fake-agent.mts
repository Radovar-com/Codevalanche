import { deriveCodevalancheProviderInstance } from "../../lib/ai/codevalancheProviderConnectionDerivation.ts"
import { createCodevalancheAgentRunOwner, createInMemoryCodevalancheAgentEventStore } from "../../lib/agent/codevalancheAgentRunOwner.ts"
import { buildCodevalancheAgentStudioRunHistory } from "../../lib/agent/codevalancheAgentStudioProjection.ts"

export function longMessage(index: number): string {
  return [`ASTRA58-ANSWER-${index}`, "Deterministic code review with an image.",
    "```typescript", ...Array.from({ length: 120 }, (_, line) => `export const value_${line} = ${index * 120 + line}; // deterministic fixture ${line}`), "```",
    `![fixture image](https://images.example.test/astra-${index}.png)`,
    `https://host-${index}.example.test/`,
    "A reproducible explanation of ownership, cancellation and cleanup. ".repeat(80)].join("\n\n")
}

/** Transport seam only: the production run owner still creates/folds all events. */
export async function installFakeAgent(page: any) {
  let count = 0, ids = 0, active = 0, streams = 0
  const runs = new Map<string, ReturnType<typeof createCodevalancheAgentRunOwner>>()
  await page.route("**/api/codevalanche-desktop/agent/runs**", async (route: any) => {
    const request = route.request(), url = new URL(request.url())
    const match = /\/agent\/runs\/([^/]+)(.*)/u.exec(url.pathname)
    if (!match) {
      if (request.method() !== "POST") return route.fulfill({ json: { ok: true, runs: buildCodevalancheAgentStudioRunHistory([...runs.values()].flatMap(owner => owner.events()), { workspaceRoot: url.searchParams.get("workspaceRoot"), readStateAtHead: id => runs.get(id)?.replay() }) } })
      const body = request.postDataJSON(), index = ++count, runId = `astra58_${index}`
      const provider = {
        id: "external-agent", transport: "in_process" as const,
        async execute() { return { ok: true, output: { assistantMessage: longMessage(index) } } },
        async executeStreaming(_request: unknown, emit: any) {
          emit.started()
          const text = longMessage(index)
          for (let offset = 0; offset < text.length; offset += 1024) emit.stdout(`${JSON.stringify({ format: "codevalanche.assistant_delta.v1", text: text.slice(offset, offset + 1024), done: false })}\n`)
          return { ok: true, output: { assistantMessage: text, summary: `ASTRA58-ANSWER-${index}` } }
        },
      }
      const owner = createCodevalancheAgentRunOwner({ store: createInMemoryCodevalancheAgentEventStore(), providers: { "external-agent": provider }, now: () => new Date().toISOString(), newId: prefix => `${prefix}_astra58_${++ids}` })
      owner.startRun({ runId, actor: { id: "local-user", kind: "local_user" }, workspace: body.workspace, goal: body.goal, engine: body.engine, permissionMode: "full", permissionSnapshot: [] })
      runs.set(runId, owner)
      // The fake has its own bound; it must not become the leak being measured.
      while (runs.size > 8) runs.delete(runs.keys().next().value!)
      return route.fulfill({ json: { ok: true, requestId: "astra58", runId, state: owner.replay() } })
    }
    const [, runId, suffix] = match, owner = runs.get(runId!)
    if (!owner) return route.fulfill({ status: 404, json: { ok: false, requestId: "astra58", error: "fixture_run_evicted" } })
    const response = () => ({ ok: true, requestId: "astra58", runId, state: owner.replay(), events: owner.events() })
    if (suffix === "/input") {
      owner.requestTool({ capabilityId: "external_agent.run", providerId: "external-agent", toolInput: request.postDataJSON().toolInput, cancelPolicy: "boundary_only" })
    }
    if (suffix === "/run/stream" || suffix === "/run") {
      active++; if(suffix === "/run/stream") streams++
      try {
        await owner.runNextActions()
        if (owner.replay().status === "running") owner.finishRun()
        if (suffix === "/run/stream") return await route.fulfill({ contentType: "text/event-stream", body: owner.events().map(event => `event: agent_event\ndata: ${JSON.stringify(event)}\n\n`).join("") + `event: final_response\ndata: ${JSON.stringify(response())}\n\n` })
      } finally { active-- }
    }
    return route.fulfill({ json: response() })
  })
  await page.route("**/api/codevalanche-desktop/agent/running*", (route: any) => route.fulfill({ json: { ok: true, runs: [], serverNowMs: Date.now() } }))
  return { stats: () => ({ messages: count, streams, activeStreams: active, retainedRuns: runs.size, lastRun: [...runs.values()].at(-1)?.replay().status ?? null }) }
}

export async function installDeterministicCatalog(page: any) {
  const choice = { connectionId: deriveCodevalancheProviderInstance({ driverId: "codex", binding: { kind: "account", accountRef: "astra58" } }).providerInstanceId, driverId: "codex", modelId: "gpt-5.6-sol", harnessId: "codex" }
  await page.route(/\/api\/(codevalanche\/models|codevalanche-desktop\/models)/u, (r: any) => r.fulfill({ json: { source: "live", defaultModelId: "codex:gpt-5.6-sol", selectedModelChoice: choice, models: [{ id: "codex:gpt-5.6-sol", label: "Deterministic agent", provider: "codex", providerStatus: "ready", isDefault: true, modelChoice: choice, connections: [{ connectionId: choice.connectionId, profileId: "astra58", isActive: true }] }], harnessExecutability: { packaged: false, entries: [{ harnessId: "codex", executable: true, reason: null }] } } }))
  await page.route("**/api/codevalanche-desktop/permissions?*", (r: any) => r.fulfill({ json: { ok: true, harnessId: "codex", providerSupported: true, profiles: [{ id: ":workspace", description: "Workspace access", allowed: true }] } }))
}
