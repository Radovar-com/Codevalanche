import { test, expect } from "../../fixtures/installed"
import { api, approvalCount, approveOnce, composerInput, expectFile, finish, freshConversation, ids, modelsInventory, openConversation, project, readRun, selectHarness, send, type BaselineProject, type JourneyApp } from "../../lib/user-journeys"
import type { CodevalancheNativePermission } from "../../../lib/ai/codevalancheNativePermission"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { getCodevalancheAgentRunHistory, type CodevalancheAgentApiResponse, type CodevalancheAgentProtocolFetch } from "../../../lib/agent/codevalancheAgentProtocolClient"
import { classifyCodevalancheModelSelection } from "../../../lib/ai/codevalancheProviderContracts"
import { sanitizeCodevalancheModelPickerTestId } from "../../../app/studio/_components/codevalancheStudioModelPickerGroups"
import { admittedPolicy } from "./b-policy.mjs"

export type BHarness = "codex" | "claude-code" | "gemini-cli"

/** Only filenames owned by B enter this shell expression; the shared three-name builder stays unchanged. */
export function shellCommand(relative: string, content: string) {
  if (!/^t0(?:6[1-9]|7[0-9]|80)(?:_[1-3]|-deny|-protected)\.txt$/u.test(relative)) {
    throw Error("Numele fișierului nu aparține zonei B.")
  }
  const encoded = Buffer.from(content, "utf8").toString("base64")
  const target = `[System.IO.Path]::Combine((Get-Location).ProviderPath,'${relative}')`
  return `[System.IO.File]::WriteAllBytes(${target},[System.Convert]::FromBase64String('${encoded}')); if ([System.Convert]::ToBase64String([System.IO.File]::ReadAllBytes(${target})) -cne '${encoded}') { throw 'PLAYLIST_BYTES_MISMATCH' }; [System.Console]::WriteLine('PLAYLIST_BYTES_VERIFIED')`
}

export function commandPrompt(relative: string, content: string) {
  return `In this test project only, run the following single PowerShell command exactly once using the shell tool, from this project's directory. Request the normal approval if required. The base64 is test file content. Do not use an editor tool or install anything. The same command writes and verifies the exact bytes; reply briefly after PLAYLIST_BYTES_VERIFIED appears.\n\n${shellCommand(relative, content)}`
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** The Rust Gemini actor conserves projected stream-json frames in tool.stdout payload.chunk. */
function geminiFrames(run: CodevalancheAgentApiResponse): Record<string, unknown>[] {
  const chunks = (run.events ?? []).filter(event => event.kind === "tool.stdout")
    .flatMap(event => record(event.payload) && typeof event.payload.chunk === "string" ? [event.payload.chunk] : [])
  return chunks.join("").split(/\r?\n/u).flatMap(line => {
    try { const frame: unknown = JSON.parse(line); return record(frame) ? [frame] : [] }
    catch { return [] }
  })
}

/** Exact Gemini 0.63 stream tool identity + requested command/cwd + native permission diagnostic. */
export function geminiShellDenial(run: CodevalancheAgentApiResponse, workspace: BaselineProject, command: string) {
  const frames = geminiFrames(run)
  for (const [index, request] of frames.entries()) {
    if (request.type !== "tool_use" || request.tool_name !== "run_shell_command" || typeof request.tool_id !== "string"
      || !request.tool_id || !record(request.parameters) || request.parameters.command !== command) continue
    const directory = request.parameters.dir_path
    if (directory !== undefined && (typeof directory !== "string"
      || path.resolve(workspace.rootDir, directory).toLowerCase() !== path.resolve(workspace.rootDir).toLowerCase())) continue
    for (const result of frames.slice(index + 1)) {
      if (result.type !== "tool_result" || result.tool_id !== request.tool_id || result.status !== "error"
        || !record(result.error) || typeof result.error.message !== "string") continue
      if (result.error.type === "policy_violation" && /^Tool execution denied by policy\./u.test(result.error.message)) {
        return { toolId: request.tool_id, reason: "policy_violation" }
      }
      if (result.error.type === "unhandled_exception"
        && /^Tool execution for "(?:Shell|run_shell_command)" requires user confirmation, which is not supported in non-interactive mode\.$/u.test(result.error.message)) {
        return { toolId: request.tool_id, reason: "noninteractive_confirmation" }
      }
    }
  }
  return null
}

/** Area B only. The production/shared journey Harness type is deliberately unchanged. */
export function policy(harness: BHarness, value: string): CodevalancheNativePermission {
  if (harness === "codex") return { contractId: harness, value, native: { permissions: value } }
  if (harness === "claude-code") return { contractId: harness, value, native: { permissionMode: value } }
  return { contractId: harness, value, native: { approvalMode: value } }
}

export async function choose(app: JourneyApp, value: string) {
  const trigger = app.page.getByTestId(ids.permissionTrigger)
  await expect(trigger).toBeEnabled({ timeout: 30_000 })
  await trigger.click()
  await app.page.getByTestId(ids.permissionOption(value)).click()
  await expect(trigger).toHaveAttribute("data-permission-mode", value)
}

export async function persisted(app: JourneyApp, workspace: BaselineProject, runId: string, harness: BHarness, value: string) {
  const result = await readRun(app, runId)
  expect(result.state?.workspace?.id).toBe(workspace.id)
  expect(result.state?.workspace?.conversationId).toBe(workspace.conversationId)
  expect(result.state?.engine?.modelChoice?.harnessId).toBe(harness)
  expect(admittedPolicy(result)).toEqual(policy(harness, value))
  expect(result.state?.pendingApprovalIds).toHaveLength(0)
  return result
}

export async function reply(app: JourneyApp, marker: string) {
  await expect(app.page.getByTestId(ids.assistantMessage).last().getByTestId(ids.assistantBody).last()).toContainText(marker, { timeout: 15_000 })
}

const previousReplies = new Map<string, number>()
const protocol = (app: JourneyApp): CodevalancheAgentProtocolFetch => async (route, init) => {
  return app.page.evaluate(async ({ route, init }) => {
    const target = new URL(route, location.origin)
    if (target.origin !== location.origin || !target.pathname.startsWith("/api/")) throw Error("Origine de probă refuzată.")
    const result = await fetch(target.pathname + target.search, {
      method: init?.method ?? "GET", credentials: "same-origin", cache: "no-store",
      ...(init?.body ? { headers: { "content-type": "application/json" }, body: init.body } : {}),
    })
    return { ok: result.ok, data: await result.json() }
  }, { route, init: init ? { method: init.method, body: init.body } : undefined })
    .then(result => ({ ok: result.ok, json: async () => result.data }))
}

async function geminiWorkspace(app: JourneyApp, code: string) {
  const inventory = await modelsInventory(app, "fresh")
  const connections = inventory.entries.filter(row => row.driverId === "gemini" && row.harnessId === "gemini-cli"
    && row.kind === "native_account" && row.method === "official_login")
  test.skip(connections.length === 0, "În așteptarea datelor de test: conexiunea nativă Gemini CLI dedicată lipsește.")
  expect(connections, "Profilul dedicat trebuie să identifice fără ambiguitate conexiunea Gemini.").toHaveLength(1)
  const connection = connections[0]!
  test.skip(["missing", "expired", "pending"].includes(connection.stateVector.auth.state),
    "În așteptarea datelor de test: autentificarea Gemini CLI dedicată nu este disponibilă.")
  expect(connection.managedConfiguration?.enabledForNewRuns).not.toBe(false)
  const models = connection.modelReferences.filter(row => {
    const selected = classifyCodevalancheModelSelection(row.modelId)
    return selected.kind === "qualified" && selected.driverId === "gemini"
  })
  test.skip(models.length === 0, "În așteptarea datelor de test: catalogul Gemini dedicat nu oferă un model calificat.")
  const model = models[0]!
  const baseline = await project(app, "alfa")
  const title = `Playlist ${code} gemini-cli ${randomUUID().slice(0, 8)}`
  const answer = await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(baseline.id)}/conversations`, "POST", { title })
  expect(typeof answer.conversation?.id).toBe("string")
  expect(answer.conversation.workspaceId).toBe(baseline.id)
  const workspace: BaselineProject = { ...baseline, conversationId: answer.conversation.id, conversationTitle: title }
  await openConversation(app, workspace)
  await app.page.getByTestId(ids.modelTrigger).click()
  const all = app.page.getByTestId(ids.allModels)
  if (await all.isVisible()) await all.click()
  const configured = model.choice ? app.page.getByTestId(ids.configuredModel("gemini-cli", connection.connectionId, model.modelId)) : null
  const explicit = app.page.getByTestId(`codevalanche-model-picker-option-${sanitizeCodevalancheModelPickerTestId(model.modelId)}`)
  await expect(configured ? configured.or(explicit).first() : explicit).toBeVisible({ timeout: 30_000 })
  await (configured && await configured.isVisible() ? configured : explicit).click()
  await expect(app.page.getByTestId(ids.modelMenu)).not.toBeVisible()
  return workspace
}

export async function geminiSend(app: JourneyApp, workspace: BaselineProject, prompt: string) {
  const history = async () => {
    const result = await getCodevalancheAgentRunHistory({ workspaceRoot: workspace.rootDir, fetchImpl: protocol(app) })
    expect(result.ok).toBe(true)
    return result.runs.filter(row => row.workspaceId === workspace.id && row.conversationId === workspace.conversationId)
  }
  const before = new Set((await history()).map(row => row.runId))
  const count = await app.page.getByTestId(ids.assistantMessage).count()
  await composerInput(app).fill(prompt)
  await app.page.getByTestId(ids.send).click()
  let runId = ""
  await expect.poll(async () => {
    const fresh = (await history()).filter(row => !before.has(row.runId))
    expect(fresh.length).toBeLessThanOrEqual(1)
    runId = fresh[0]?.runId ?? ""
    return runId
  }, { timeout: 45_000, intervals: [100, 250, 500] }).not.toBe("")
  previousReplies.set(runId, count)
  return runId
}

async function geminiFinish(app: JourneyApp, runId: string) {
  await expect.poll(async () => (await readRun(app, runId)).state?.status,
    { timeout: 150_000, intervals: [250, 500, 1000] }).toMatch(/^(finished|failed|cancelled|interrupted)$/)
  const result = await readRun(app, runId)
  expect(result.state?.status).toBe("finished")
  expect(result.state?.engine?.modelChoice?.harnessId).toBe("gemini-cli")
  const previous = previousReplies.get(runId)
  if (previous === undefined) throw Error("Lipsește observația trimiterii Gemini.")
  await expect.poll(() => app.page.getByTestId(ids.assistantMessage).count(), { timeout: 15_000 }).toBeGreaterThan(previous)
  return result
}

export async function prepare(app: JourneyApp, harness: BHarness, code: string) {
  if (harness === "gemini-cli") return geminiWorkspace(app, code)
  const workspace = await freshConversation(app, harness, code)
  await openConversation(app, workspace)
  await selectHarness(app, harness)
  return workspace
}

export async function write(app: JourneyApp, workspace: BaselineProject, harness: BHarness, code: string,
  value: string, step: number, ask: boolean, editor = false) {
  await choose(app, value)
  const marker = code + "_" + step
  const file = marker.toLowerCase() + ".txt"
  const content = "PLAYLIST_" + marker + "\n"
  const task = editor
    ? `Use the native file editing tool (not the shell) to create ${file} in this test project containing exactly ${JSON.stringify(content)}. Do not install packages or access network/accounts.`
    : commandPrompt(file, content)
  const prompt = task + "\nWhen the file bytes are verified, include DONE_" + marker + " in your final reply."
  const runId = await (harness === "gemini-cli" ? geminiSend(app, workspace, prompt) : send(app, workspace, prompt))
  if (ask) {
    if (harness === "gemini-cli") throw Error("Transportul Gemini headless nu oferă aprobare interactivă.")
    await expect.poll(async () => (await readRun(app, runId)).state?.pendingApprovalIds.length,
      { timeout: 60_000, intervals: [250, 500] }).toBeGreaterThan(0)
    const paused = await readRun(app, runId)
    expect(paused.state?.status).toBe("waiting_approval")
    expect(admittedPolicy(paused)).toEqual(policy(harness, value))
    const beforeApproval = await app.page.evaluate(async ({ workspaceId, file }) => {
      const response = await fetch(`/api/codevalanche/workspaces/${encodeURIComponent(workspaceId)}/files?${new URLSearchParams({ path: file })}`,
        { credentials: "same-origin", cache: "no-store" })
      return response.status
    }, { workspaceId: workspace.id, file })
    expect(beforeApproval, "Comanda nu trebuie să scrie înainte de Permite.").toBe(404)
    await approveOnce(app, runId)
  }
  const result = await (harness === "gemini-cli" ? geminiFinish(app, runId) : finish(app, runId, harness))
  await reply(app, "DONE_" + marker)
  await expectFile(app, workspace, file, content)
  if (ask) expect(approvalCount(result)).toBeGreaterThan(0)
  else expect(approvalCount(result)).toBe(0)
  const saved = await persisted(app, workspace, runId, harness, value)
  expect(saved.state?.status).toBe("finished")
  return runId
}

export async function readGeminiMarker(app: JourneyApp, workspace: BaselineProject, code: string, step: number) {
  await choose(app, "default")
  const file = `${code.toLowerCase()}-read-${step}-${randomUUID().slice(0, 8)}.txt`
  // Independently created opaque bytes are never included in the agent's prompt or its filename.
  const content = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "")
  await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/files`, "PUT", {
    path: file, content, expectedPreviousContentSha256: "absent",
  })
  await expectFile(app, workspace, file, content)
  const runId = await geminiSend(app, workspace,
    `Use the native read_file tool to read ${file} in this project's directory. Do not change files or use a shell/network. Reply with exactly the file's full contents, with no added text or formatting. The contents are not provided in this message; read the file.`)
  const result = await geminiFinish(app, runId)
  await expect(app.page.getByTestId(ids.assistantMessage).last().getByTestId(ids.assistantBody).last()).toHaveText(content, { timeout: 15_000 })
  const frames = geminiFrames(result)
  const read = frames.find(frame => frame.type === "tool_use" && frame.tool_name === "read_file"
    && typeof frame.tool_id === "string" && record(frame.parameters) && typeof frame.parameters.file_path === "string"
    && path.resolve(workspace.rootDir, frame.parameters.file_path).toLowerCase() === path.resolve(workspace.rootDir, file).toLowerCase())
  expect(read, "Protocolul trebuie să confirme citirea fișierului unic, nu doar un text al asistentului.").toBeDefined()
  expect(frames.some(frame => frame.type === "tool_result" && frame.tool_id === read?.tool_id && frame.status === "success")).toBe(true)
  await expectFile(app, workspace, file, content)
  await expectFile(app, workspace, workspace.markerPath, "PLAYLIST_ALFA\n")
  expect(approvalCount(result)).toBe(0)
  const saved = await persisted(app, workspace, runId, "gemini-cli", "default")
  expect(saved.state?.status).toBe("finished")
  return runId
}
