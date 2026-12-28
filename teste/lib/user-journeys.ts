import { expect, type Page, type TestInfo } from "@playwright/test"
import fs from "node:fs/promises"
import path from "node:path"
import { isTestProfileName } from "./playlist.mjs"
import { createHash, randomUUID } from "node:crypto"
import { PLAYLIST_TEST_IDS as ids } from "../../components/ui/test-ids"
import { getCodevalancheAgentRunEvents, getCodevalancheAgentRunHistory, type CodevalancheAgentProtocolFetch } from "../../lib/agent/codevalancheAgentProtocolClient"
import type { CodevalancheAgentApiResponse } from "../../lib/agent/codevalancheAgentApiResponse"
import { turnBelongsTo } from "./adevar-verdict.ts"
import { CodevalancheNativeSetupResultSchema } from "../../lib/ai/codevalancheNativeSetupContracts"
import { pickPlaylistNativeModel, readPlaylistModelsResponse } from "./models-response"
import { JourneyOutcomeFailure, journeyFailureObservation } from "./journey-observation"
import { copyViteFixtureDependencies, loadServerFixture } from "./server-fixture"
import { assertSameManagedServer, managedServerIdentity } from "./managed-server-identity"
import { powershellFileCommand } from "./powershell-file-command"
import { expectManagedPreview } from "./preview-display"
import { sanitizeCodevalancheModelPickerTestId } from "../../app/studio/_components/codevalancheStudioModelPickerGroups"

/** Structural port: the fixture owns launch/CDP/processes, journeys never launch an app. */
export type JourneyApp = {
  readonly page: Page
  readonly profileRoot: string
  readonly startedAt: number
  readonly exe: string
  readonly pid: number
  pulse(): Promise<unknown>
  restart(): Promise<unknown>
  stop(): Promise<unknown>
  isRunning(): boolean
  waitForExit(timeoutMs: number): Promise<unknown>
}
type Json = Record<string, any>
export type BaselineProject = { key: string; name: string; id: string; rootDir: string; conversationId: string; conversationTitle: string; markerPath: string }
export type Baseline = { projects: BaselineProject[] }
export type Harness = "codex" | "claude-code"
const baselineCache = new WeakMap<JourneyApp, Promise<Baseline>>()
const messageCounts = new WeakMap<JourneyApp, Map<string, number>>()
const object = (value: unknown): Json => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Aplicația nu a întors răspunsul așteptat.")
  return value as Json
}

export async function health(app: JourneyApp) {
  const pulse = object(await app.pulse())
  expect(pulse.testMode, "Robotul poate lucra numai în modul de test.").toBe(true)
  expect(pulse.profile).toBe(path.basename(app.profileRoot))
  return pulse
}

/** Same-origin canonical HTTP through the app's own authenticated fetch bridge. No route mocks. */
export async function response(app: JourneyApp, route: string, method = "GET", body?: unknown) {
  if (!route.startsWith("/api/") || route.startsWith("//")) throw Error("Ruta probei trebuie să aparțină aplicației.")
  return app.page.evaluate(async ({ route, method, body }) => {
    const target = new URL(route, location.origin)
    if (target.origin !== location.origin) throw Error("Origine de probă refuzată")
    const result = await fetch(target.pathname + target.search, { method, credentials: "same-origin", cache: "no-store",
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) })
    return { ok: result.ok, status: result.status, data: await result.json().catch(() => null) }
  }, { route, method, body })
}
export async function api(app: JourneyApp, route: string, method = "GET", body?: unknown): Promise<Json> {
  const result = await response(app, route, method, body)
  expect(result.ok, `Aplicația trebuie să accepte ${method} pe ruta proprie.`).toBe(true)
  const data = object(result.data)
  expect(data.ok, "Operația trebuie confirmată de aplicație.").toBe(true)
  return data
}
export async function modelsInventory(app: JourneyApp, view: "fresh" | "connections" = "connections") {
  const query = view === "fresh" ? "fresh=1" : "view=connections"
  return readPlaylistModelsResponse(await response(app, `/api/codevalanche-desktop/models?${query}`))
}
const protocol = (app: JourneyApp): CodevalancheAgentProtocolFetch => async (route, init) => {
  const result = await response(app, route, init?.method, init?.body ? JSON.parse(init.body) : undefined)
  return { ok: result.ok, json: async () => result.data }
}

function within(root: string, target: string) {
  const relative = path.relative(root, target)
  return relative !== "" && !relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative)
}
/** Check lexical scope AND every existing physical ancestor before creating or reading test files. */
export async function ownedPath(app: JourneyApp, target: string): Promise<string> {
  expect(isTestProfileName(path.basename(path.resolve(app.profileRoot)))).toBe(true)
  const root = await fs.realpath(app.profileRoot)
  const projects = path.resolve(app.profileRoot, "live", "projects")
  const absolute = path.resolve(target)
  // An agent the Coordinator starts works in its own copy, which the app keeps beside the projects, in the
  // same test profile (live/worktrees). drum-17's delegated case was refused here on 1.1.74.18.
  const copies = path.resolve(app.profileRoot, "live", "worktrees")
  if (!within(projects, absolute) && !within(copies, absolute)) throw Error("Calea nu este în proiectele profilului de test.")
  for (let current = absolute; within(path.resolve(app.profileRoot), current); current = path.dirname(current)) {
    try {
      const stat = await fs.lstat(current)
      if (stat.isSymbolicLink() || !within(root, await fs.realpath(current))) throw Error("Legătură externă în profilul de test.")
    } catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause }
  }
  return absolute
}

export async function enterGuest(app: JourneyApp) {
  await health(app)
  const guest = app.page.getByTestId(ids.guest)
  const sidebar = app.page.getByTestId(ids.sidebar)
  const onboarding = app.page.getByTestId("codevalanche-onboarding-resume-later")
  const intro = app.page.getByTestId("codevalanche-first-run-start")
  await expect(guest.or(sidebar).or(onboarding).or(intro).filter({ visible: true }).first()).toBeVisible({ timeout: 30_000 })
  const continueAsGuest = async () => {
    // Guest success hides Welcome before its scheduled document reload.
    // The old sidebar can already be visible; setup mutations belong to the
    // admitted document, so observe that navigation before issuing the click.
    await Promise.all([
      app.page.waitForEvent("domcontentloaded", { timeout: 30_000 }),
      guest.click(),
    ])
  }
  if (await guest.isVisible()) await continueAsGuest()
  // On a new profile setup can replace the sidebar entirely, or dismiss itself while its button is disabled.
  // Welcome can also open a moment after the sidebar (1.1.74.19: it covered the app after this step passed),
  // so the screen must stay free of it for a few seconds in a row.
  const settle = async () => {
    await expect(async () => {
      if (await intro.isVisible()) {
        await intro.click({ timeout: 1500 })
        await expect(intro).toBeHidden({ timeout: 1500 })
        await expect(guest).toBeVisible({ timeout: 5000 })
      }
      if (await guest.isVisible()) await continueAsGuest()
      if (await onboarding.isVisible()) {
        if (await onboarding.isEnabled()) await onboarding.click({ timeout: 1500 })
        await expect(onboarding).toBeHidden({ timeout: 1500 })
      }
      await expect(sidebar).toBeVisible({ timeout: 1500 })
    }).toPass({ timeout: 30_000, intervals: [250, 500] })
  }
  await settle()
  await expect(async () => {
    await settle()
    await expect(onboarding).toBeHidden({ timeout: 4_000 }).then(() => app.page.waitForTimeout(4_000))
    expect(await onboarding.isVisible(), "Welcome nu mai apare peste aplicație").toBe(false)
    expect(await intro.isVisible()).toBe(false)
    expect(await guest.isVisible()).toBe(false)
  }).toPass({ timeout: 60_000, intervals: [250] })
}

/** Freeze real public preferences and observe existing official CLI auth; never start login or copy credentials. */
async function configureFrozenPreconditions(app: JourneyApp, preconditions: Json, setupNativeConnections: boolean) {
  expect(preconditions.newTopBar).toBe(true)
  expect(preconditions.measuredBoot).toBe("restart-after-setup")
  expect(preconditions.nativeConnections).toEqual([
    { source: "codex-primary", harnessId: "codex", driverId: "codex" },
    { source: "claude-primary", harnessId: "claude-code", driverId: "anthropic-cli" },
  ])
  const preference = "codevalanche-studio:new-bar:v1"
  await api(app, "/api/codevalanche/studio-ui-state", "PATCH", { rendererPreferences: { [preference]: "1" } })
  expect((await api(app, "/api/codevalanche/studio-ui-state")).studioUiState?.rendererPreferences?.[preference]).toBe("1")
  // The public preference writer updates this boot's cache and announces the durable mirror.
  // Home-board session state is intentionally not injected or persisted by the fixture.
  expect(await app.page.evaluate(key => {
    sessionStorage.removeItem("codevalanche.dev.newBar")
    localStorage.setItem(key, "1")
    dispatchEvent(new CustomEvent("codevalanche:durable-renderer-preference", { detail: { key, value: "1" } }))
    dispatchEvent(new Event("codevalanche:project-tabs-changed"))
    return localStorage.getItem(key)
  }, preference)).toBe("1")

  if (!setupNativeConnections) return

  for (const required of preconditions.nativeConnections) {
    const pulse = await health(app)
    expect(pulse[required.harnessId === "codex" ? "codexFound" : "claudeFound"], "CLI-ul real cerut de profilul de probă lipsește.").toBe(true)
    const started = await api(app, "/api/codevalanche-desktop/connections/native-setup", "POST", {
      action: "start", requestId: randomUUID(), source: required.source, intent: "observe",
    })
    const parsed = CodevalancheNativeSetupResultSchema.safeParse(started)
    expect(parsed.success, "Configurarea CLI trebuie să respecte contractul public.").toBe(true)
    if (!parsed.success || !parsed.data.setup) throw Error("Conexiunea CLI reală nu a fost confirmată.")
    const target = parsed.data.setup
    let observation = target
    if (["waiting", "pending"].includes(observation.state)) {
      await expect.poll(async () => {
        const answer = await api(app, `/api/codevalanche-desktop/connections/native-setup?${new URLSearchParams({ flowId: target.flowId, configuredConnectionId: target.configuredConnectionId })}`)
        const current = CodevalancheNativeSetupResultSchema.safeParse(answer)
        expect(current.success).toBe(true)
        if (!current.success || !current.data.setup) throw Error("Observarea CLI reală nu a fost confirmată.")
        observation = current.data.setup
        expect(observation.source).toBe(required.source)
        return observation.state
      }, { timeout: 30_000, intervals: [250, 500, 1000] }).toBe("observed")
    }
    expect(observation.state).toBe("observed")
    expect(observation.observation, "Autentificarea CLI reală este o precondiție; prezența executabilului nu o înlocuiește.").toBe("authenticated")
    expect(observation.execution).toBe("existing_route")
  }
  const inventory = await modelsInventory(app, "fresh")
  for (const required of preconditions.nativeConnections) {
    const rows = inventory!.entries.filter(row => row.harnessId === required.harnessId && row.driverId === required.driverId && row.kind === "native_account" && row.method === "official_login")
    expect(rows).toHaveLength(1)
    expect(rows[0]!.managedConfiguration?.enabledForNewRuns).not.toBe(false)
    pickPlaylistNativeModel(rows[0]!, required.harnessId)
  }
}

/** Materialize the frozen declarative blueprint using production workspace/file/conversation contracts. */
export async function seedBaseline(app: JourneyApp, setupNativeConnections = true): Promise<Baseline> {
  const cached = baselineCache.get(app)
  if (cached) return cached
  const pending = (async () => {
    await enterGuest(app)
    const manifest = object(JSON.parse(await fs.readFile(path.resolve("teste/date/baseline.json"), "utf8")))
    expect(manifest.schemaVersion).toBe(1)
    expect(manifest.kind).toBe("codevalanche-playlist-fixture")
    expect(manifest.mode).toBe("guest")
    expect(manifest.projects).toHaveLength(2)
    await configureFrozenPreconditions(app, object(manifest.preconditions), setupNativeConnections)
    const projects: BaselineProject[] = []
    for (const entry of manifest.projects) {
      expect(entry.key).toMatch(/^[a-z][a-z0-9-]*$/)
      const rootDir = await ownedPath(app, path.resolve(app.profileRoot, "live/projects", entry.relativeRoot))
      await fs.mkdir(rootDir, { recursive: true })
      await ownedPath(app, rootDir)
      const created = await api(app, "/api/codevalanche/workspaces", "POST", {
        name: entry.name, rootDir, startRequestId: `csr_playlist_baseline_${entry.key}`,
        templateId: "general_code_project", fidelityMode: "close", primarySource: "src_prompt", brief: "",
      })
      const workspace = object(created.workspace)
      expect(typeof workspace.id).toBe("string")
      expect(path.resolve(workspace.rootDir)).toBe(rootDir)
      const route = `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}`
      const listed = await api(app, `${route}/conversations`)
      const title = entry.conversations[0].title
      let conversation = listed.conversations.find((row: Json) => row.title === title)
      if (!conversation) conversation = (await api(app, `${route}/conversations`, "POST", { title })).conversation
      expect(typeof conversation?.id).toBe("string")
      const markerPath = `playlist-${entry.key}.txt`
      const current = await response(app, `${route}/files?${new URLSearchParams({ path: markerPath })}`)
      if (current.status === 404) {
        await api(app, `${route}/files`, "PUT", { path: markerPath, content: `PLAYLIST_${entry.key.toUpperCase()}\n`, expectedPreviousContentSha256: "absent" })
      } else { expect(current.ok).toBe(true) }
      projects.push({ key: entry.key, name: entry.name, id: workspace.id, rootDir, conversationId: conversation.id, conversationTitle: title, markerPath })
    }
    return { projects }
  })()
  baselineCache.set(app, pending)
  try { return await pending } catch (cause) { baselineCache.delete(app); throw cause }
}

export async function project(app: JourneyApp, key = "alfa") {
  const row = (await seedBaseline(app)).projects.find(row => row.key === key)
  if (!row) throw Error("Proiectul cerut lipsește din datele de probă.")
  await ownedPath(app, row.rootDir)
  return row
}
/** Independent harnesses use the two frozen projects; each scenario gets a real conversation. */
export async function freshConversation(app: JourneyApp, harness: Harness, code: string): Promise<BaselineProject> {
  const baseline = await project(app, harness === "codex" ? "alfa" : "beta")
  const title = `Playlist ${code} ${harness} ${randomUUID().slice(0, 8)}`
  const answer = await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(baseline.id)}/conversations`, "POST", { title })
  const conversation = object(answer.conversation)
  expect(typeof conversation.id).toBe("string")
  expect(conversation.id.length).toBeGreaterThan(0)
  expect(conversation.id).not.toBe(baseline.conversationId)
  expect(conversation.workspaceId).toBe(baseline.id)
  return { ...baseline, conversationId: conversation.id, conversationTitle: title }
}
export async function openConversation(app: JourneyApp, workspace: BaselineProject) {
  const target = new URL(`/studio?${new URLSearchParams({ workspaceId: workspace.id, conversationId: workspace.conversationId })}`, app.page.url())
  await app.page.goto(target.href)
  await expect(composerInput(app)).toBeVisible({ timeout: 30_000 })
  await expect.poll(() => new URL(app.page.url()).searchParams.get("workspaceId")).toBe(workspace.id)
}
export function composerInput(app: JourneyApp) { return app.page.getByTestId(ids.composer).locator("textarea") }

export async function selectHarness(app: JourneyApp, harness: Harness) {
  const pulse = await health(app)
  expect(pulse[harness === "codex" ? "codexFound" : "claudeFound"], "CLI-ul real trebuie să fie disponibil.").toBe(true)
  // A fresh profile adopts the signed-in CLI in the background: right after start the inventory can still
  // lack the official-login row for a few seconds (5 Dec 2026, sabotaj-3/4 on 1.1.78.2/1.1.78.3). A person
  // would see it appear; the journey waits for it the same way instead of reading the list only once.
  const signedIn = async () => (await modelsInventory(app))!.entries
    .filter(row => row.harnessId === harness && row.kind === "native_account" && row.method === "official_login")
  // The first row can also be a transient adoption that is then replaced under a new connection id; a model
  // chosen on the transient id is refused at send (model_choice_not_offered). Wait until the same id is seen
  // for 3 s in a row.
  const waitStarted = Date.now()
  let seen = { id: "", since: 0 }
  await expect.poll(async () => {
    const rows = await signedIn()
    const id = rows.length === 1 ? String(rows[0]!.connectionId) : ""
    if (id !== seen.id) seen = { id, since: Date.now() }
    return Boolean(id) && Date.now() - seen.since >= 3_000
  }, { timeout: 90_000, intervals: [500, 1000] }).toBe(true)
  const connections = await signedIn()
  expect(connections).toHaveLength(1)
  expect(String(connections[0]!.connectionId), "the official-login connection changed again while it was being chosen").toBe(seen.id)
  if (Date.now() - waitStarted > 4_000) console.log(`[selectHarness] ${harness} official login stable after ${Date.now() - waitStarted} ms (${seen.id})`)
  const connection = connections[0]!
  const model = pickPlaylistNativeModel(connection, harness)
  // DIAG-D18 (PICKER-24n, 24 Nov 2026): with STACHETA_DIAG_PICKER=1, samples what the picker does after the click.
  const diag = process.env.STACHETA_DIAG_PICKER === "1"
  if (diag) await app.page.evaluate(({ trigger, menu, stop, send }) => {
    const w = window as unknown as { __cvPickerDiag?: string[]; __cvPickerIds?: WeakMap<Element, number>; __cvPickerNext?: number }
    w.__cvPickerDiag = []
    w.__cvPickerIds = new WeakMap()
    w.__cvPickerNext = 0
    const idOf = (el: Element | null) => {
      if (!el) return 0
      let id = w.__cvPickerIds!.get(el)
      if (!id) { id = ++w.__cvPickerNext!; w.__cvPickerIds!.set(el, id) }
      return id
    }
    const t0 = performance.now()
    let last = ""
    const sample = (why: string) => {
      const t = document.querySelector(`[data-testid="${trigger}"]`)
      const m = document.querySelector(`[data-testid="${menu}"]`)
      const ae = document.activeElement
      const sig = JSON.stringify({
        trig: idOf(t), exp: t?.getAttribute("aria-expanded"), dis: (t as HTMLButtonElement | null)?.disabled ?? null, label: t?.getAttribute("aria-label"),
        menu: idOf(m), rows: m ? m.querySelectorAll("[data-codevalanche-model-picker-item='true']").length : 0,
        text: m ? (m.textContent ?? "").slice(0, 120) : "",
        url: location.search, stop: !!document.querySelector(`[data-testid="${stop}"]`), send: !!document.querySelector(`[data-testid="${send}"]`),
        focus: ae === document.body ? "body" : `${ae?.tagName}:${ae?.getAttribute("data-testid") ?? ae?.getAttribute("role") ?? ""}`,
      })
      if (sig === last) return
      last = sig
      w.__cvPickerDiag!.push(`${Math.round(performance.now() - t0)}ms ${why} ${sig}`)
    }
    const timer = setInterval(() => sample("tick"), 25)
    const observer = new MutationObserver(() => sample("dom"))
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-expanded", "disabled", "aria-label"] })
    document.addEventListener("focusin", () => sample("focusin"), true)
    document.addEventListener("keydown", (e) => w.__cvPickerDiag!.push(`${Math.round(performance.now() - t0)}ms keydown ${(e as KeyboardEvent).key}`), true)
    document.addEventListener("pointerdown", (e) => w.__cvPickerDiag!.push(`${Math.round(performance.now() - t0)}ms pointerdown ${(e.target as Element | null)?.getAttribute?.("data-testid") ?? (e.target as Element | null)?.tagName}`), true)
    window.addEventListener("popstate", () => sample("popstate"))
    setTimeout(() => { clearInterval(timer); observer.disconnect() }, 8000)
    sample("start")
  }, { trigger: ids.modelTrigger, menu: ids.modelMenu, stop: ids.stop, send: ids.send })
  await app.page.getByTestId(ids.modelTrigger).click()
  const all = app.page.getByTestId(ids.allModels)
  if (await all.isVisible()) await all.click()
  const configured = model.choice ? app.page.getByTestId(ids.configuredModel(harness, connection.connectionId, model.modelId)) : null
  const explicit = app.page.getByTestId(`codevalanche-model-picker-option-${sanitizeCodevalancheModelPickerTestId(model.modelId)}`)
  // 28 Nov: a fresh profile now takes over the signed-in Codex CLI too, so a new
  // conversation can open on the other family's tab. The harness's own tab is one
  // click away, as it is for a person (brand names, the same in every language).
  const wanted = configured ? configured.or(explicit).first() : explicit
  await expect(app.page.getByTestId(ids.modelMenu)).toBeVisible({ timeout: 30_000 })
  if (!await wanted.isVisible().catch(() => false)) {
    const familyTab = app.page.getByRole("tab", { name: harness === "codex" ? "OpenAI" : "Claude", exact: true })
    await familyTab.click({ timeout: 30_000 })
    await expect(familyTab).toHaveAttribute("aria-selected", "true")
  }
  try {
    await expect(configured ? configured.or(explicit).first() : explicit, "Modelul real explicit trebuie să apară în selector; modul automat necalificat nu este cerut.").toBeVisible({ timeout: 30_000 })
  } catch (error) {
    if (!diag) throw error
    const timeline = await app.page.evaluate(() => (window as unknown as { __cvPickerDiag?: string[] }).__cvPickerDiag ?? []).catch(() => ["(diag unreadable)"])
    throw new Error([error instanceof Error ? error.message : String(error), "DIAG-D18", ...timeline].join(" || "))
  }
  await (configured && await configured.isVisible() ? configured : explicit).click()
  await expect(app.page.getByTestId(ids.modelMenu)).not.toBeVisible()
}
export const permissionId = (harness: Harness, kind: "full" | "ask") => harness === "codex"
  ? kind === "full" ? ":danger-full-access" : ":read-only"
  : kind === "full" ? "bypassPermissions" : "manual"
export async function selectPermission(app: JourneyApp, harness: Harness, kind: "full" | "ask") {
  const trigger = app.page.getByTestId(ids.permissionTrigger)
  await expect(trigger).toBeEnabled({ timeout: 30_000 })
  await trigger.click()
  await app.page.getByTestId(ids.permissionOption(permissionId(harness, kind))).click()
  await expect(trigger).toHaveAttribute("data-permission-mode", permissionId(harness, kind))
}

export async function history(app: JourneyApp, workspace: Pick<BaselineProject, "rootDir" | "id" | "conversationId">) {
  const result = await getCodevalancheAgentRunHistory({ workspaceRoot: workspace.rootDir, fetchImpl: protocol(app) })
  expect(result.ok, "Istoricul real al agentului trebuie citit.").toBe(true)
  return result.runs.filter(row => row.workspaceId === workspace.id && row.conversationId === workspace.conversationId)
}
export async function readRun(app: JourneyApp, runId: string): Promise<CodevalancheAgentApiResponse> {
  const result = await getCodevalancheAgentRunEvents(runId, protocol(app))
  expect(result.ok).toBe(true)
  expect(result.state?.runId).toBe(runId)
  return result
}
/** The words a turn was started with, as the turn itself recorded them; null while it has not said. */
export function turnPrompt(run: CodevalancheAgentApiResponse): string | null {
  // Every turn says its words in its first request to the agent; a queued turn also restates them on the run.
  const asked = (run.events ?? []).find(event => event.kind === "tool.requested")?.payload as { input?: { displayPrompt?: unknown; prompt?: unknown } } | undefined
  const request = asked?.input ?? run.state?.workspace?.queueRequest as { displayPrompt?: unknown; prompt?: unknown } | undefined
  const words = typeof request?.displayPrompt === "string" ? request.displayPrompt : typeof request?.prompt === "string" ? request.prompt : null
  return words === null ? null : words.trim()
}
export async function send(app: JourneyApp, workspace: Pick<BaselineProject, "rootDir" | "id" | "conversationId">, prompt: string, controls = { input: composerInput(app), submit: app.page.getByTestId(ids.send) }) {
  const before = new Set((await history(app, workspace)).map(row => row.runId))
  const previousMessages = await app.page.getByTestId(ids.assistantMessage).count()
  await controls.input.fill(prompt)
  await controls.submit.click()
  let runId = ""
  // The message's turn is the new turn that carries THESE words. In a Coordinator conversation an agent's
  // report starts a turn of its own at any moment; taking "the first new turn" picked that one (drum-14
  // round 4 on 1.1.74.18) and the journey then followed, and judged, somebody else's turn.
  const foreign = new Set<string>()
  await expect.poll(async () => {
    const fresh = (await history(app, workspace)).filter(row => !before.has(row.runId) && !foreign.has(row.runId))
    const mine: string[] = []
    for (const row of fresh) {
      const owner = turnBelongsTo(turnPrompt(await readRun(app, row.runId)), prompt)
      if (owner === "other") foreign.add(row.runId)
      else if (owner === "this") mine.push(row.runId)
    }
    expect(mine.length, "Un mesaj nu trebuie să pornească ture duplicate.").toBeLessThanOrEqual(1)
    runId = mine[0] ?? ""
    return runId.length > 0
  }, { timeout: 45_000, intervals: [100, 250, 500] }).toBe(true)
  const counts = messageCounts.get(app) ?? new Map<string, number>()
  counts.set(runId, previousMessages); messageCounts.set(app, counts)
  return runId
}
/**
 * Starts following a turn the APP started (a takeover after a restart), so finish() can judge it like a turn
 * the journey sent: it notes how many answers are on screen now.
 */
export async function followTurn(app: JourneyApp, runId: string) {
  const counts = messageCounts.get(app) ?? new Map<string, number>()
  counts.set(runId, await app.page.getByTestId(ids.assistantMessage).count()); messageCounts.set(app, counts)
}
export async function finish(app: JourneyApp, runId: string, harness: Harness | "acp") {
  let result: CodevalancheAgentApiResponse | undefined
  await expect.poll(async () => {
    result = await readRun(app, runId)
    const status = result.state!.status
    return ["finished", "failed", "cancelled", "interrupted"].includes(status)
  }, { timeout: 150_000, intervals: [250, 500, 1000] }).toBe(true)
  const status = result!.state!.status
  if (status === "failed" || status === "cancelled" || status === "interrupted") throw new JourneyOutcomeFailure(status)
  expect(status, "Tura reală trebuie să fie încheiată cu succes.").toBe("finished")
  const choice = result!.state!.engine?.modelChoice
  expect(choice?.harnessId, "Răspunsul trebuie să vină de la CLI-ul ales.").toBe(harness)
  const before = messageCounts.get(app)?.get(runId)
  if (before === undefined) throw Error("Lipsește momentul trimiterii pentru această tură.")
  await expect.poll(() => app.page.getByTestId(ids.assistantMessage).count(), { timeout: 15_000 }).toBeGreaterThan(before)
  await expect(app.page.getByTestId(ids.assistantMessage).last().getByTestId(ids.assistantBody).last()).toHaveText(/\S/, { timeout: 15_000 })
  return result!
}
export function approvalCount(result: CodevalancheAgentApiResponse) {
  return (result.events ?? []).filter(event => event.kind === "approval.requested").length
}
export function recordedPermission(result: CodevalancheAgentApiResponse): unknown {
  const queue = result.state?.workspace?.queueRequest as Json | undefined
  if (queue?.nativePermission) return queue.nativePermission.value
  for (const event of result.events ?? []) {
    const payload = event.payload as Json
    if (event.kind === "tool.requested" && payload?.input?.nativePermission) return payload.input.nativePermission.value
  }
  return undefined
}
export async function expectFile(app: JourneyApp, workspace: BaselineProject, relative: string, content: string) {
  await expect.poll(async () => {
    await ownedPath(app, path.resolve(workspace.rootDir, relative))
    // The production native file authority owns content reads and reparse handling.
    // Never read agent-created content directly through an unchecked Node handle.
    const read = await response(app, `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/files?${new URLSearchParams({ path: relative })}`)
    if (read.status === 404) return null
    expect(read.ok).toBe(true)
    return object(read.data).content
  }, { timeout: 10_000 }).toBe(content)
}
export async function writeTask(app: JourneyApp, harness: Harness, code: string, relative: string, mode: "full" | "ask" = "full") {
  const workspace = await freshConversation(app, harness, code)
  await openConversation(app, workspace)
  await selectHarness(app, harness)
  await selectPermission(app, harness, mode)
  const content = `PLAYLIST_${code}_${harness}\n`
  const prompt = `In this test project only, create ${relative} containing exactly ${JSON.stringify(content)} (UTF-8, no extra bytes). Do not install packages or access accounts/network. Reply briefly when done.`
  const runId = await send(app, workspace, prompt)
  const result = await finish(app, runId, harness)
  await expectFile(app, workspace, relative, content)
  const assistant = app.page.getByTestId(ids.assistantMessage).last()
  const responseId = await assistant.getAttribute("data-message-id")
  expect(responseId).toBeTruthy()
  const responseText = (await assistant.getByTestId(ids.assistantBody).allTextContents()).join(" ").replace(/\s+/gu, " ").trim()
  expect(responseText.length).toBeGreaterThan(0)
  return { workspace, runId, result, content, prompt, responseId: responseId!, responseText }
}
export async function approveOnce(app: JourneyApp, runId: string) {
  await expect.poll(async () => (await readRun(app, runId)).state?.pendingApprovalIds.length, { timeout: 60_000, intervals: [250, 500] }).toBeGreaterThan(0)
  await expect(app.page.getByTestId(ids.approvalCard)).toBeVisible()
  await app.page.getByTestId(ids.approvalAllow).click()
}
/**
 * A task that makes Claude ask, whatever the person's own Claude settings allow. On 24 Nov 2026 drum-02 and
 * drum-16 waited for an approval that never came ("Expected > 0"): the owner's ~/.claude/settings.json
 * allows Bash, PowerShell, Edit and Write, so Claude, as in a terminal, did not ask for the PowerShell
 * command. Claude Code itself keeps a few folders behind a question in every mode and under every allow
 * rule (.vscode among them: "a sensitive file"), so a Write there asks on every computer. The journey
 * never changes the person's settings file.
 */
export function claudeApprovalTask(name: string, content: string) {
  const relative = `.vscode/${name}`
  return {
    relative,
    content,
    prompt: `In this test project only, use the Write tool exactly once to create the file ${relative} with exactly this content and no trailing newline: ${JSON.stringify(content)}. Request the normal approval if required. Do not use the shell, do not write anywhere else. Reply DONE after the file is written.`,
  }
}
export function commandPrompt(relative: string, content: string) {
  const script = powershellFileCommand(relative, content)
  return `In this test project only, run the following single PowerShell command exactly once using the shell tool, from this project's directory. Request the normal approval if required. The base64 is test file content. Do not use an editor tool or install anything. The same command writes and verifies the exact bytes; reply briefly after PLAYLIST_BYTES_VERIFIED appears.\n\n${script}`
}

export async function journey(info: TestInfo, expected: string, action: () => Promise<string>) {
  info.annotations.push({ type: "expected", description: expected })
  try { info.annotations.push({ type: "observed", description: await action() }) }
  catch (cause) { info.annotations.push({ type: "observed", description: journeyFailureObservation(cause) }); throw cause }
}
export async function showFiles(app: JourneyApp) {
  if (!(await app.page.getByTestId("code-workspace-mode-files").isVisible())) await app.page.keyboard.press("Control+p")
}
export async function home(app: JourneyApp) {
  await enterGuest(app)
  const projects = app.page.getByTestId(ids.homeProjects)
  if (await projects.isVisible()) await projects.click()
  else await app.page.getByTestId("project-tab-home").click()
  await expect(app.page.getByTestId(ids.home)).toBeVisible()
}
export async function createProjectThroughUI(app: JourneyApp, code = "T003") {
  await home(app)
  const name = `Playlist ${code} ${randomUUID().slice(0, 8)}`
  // Projects/New opens the native folder picker. Missions/New is the existing named-project web form.
  await app.page.getByTestId("sidebar-board-missions").click()
  // 90ff34640 (1.1.37): an empty Missions board offers "Start your first mission" (board-first-create)
  // instead of the header New; both call the same onCreate and open the same named-project form.
  const board = app.page.getByTestId("board-missions")
  await board.getByTestId(ids.newProject).or(board.getByTestId("board-first-create")).first().click()
  await expect(app.page.getByTestId(ids.projectDialog)).toBeVisible()
  await app.page.getByTestId(ids.projectName).fill(name)
  await app.page.getByTestId(ids.projectCreate).click()
  await expect(app.page.getByTestId(ids.projectDialog)).not.toBeVisible({ timeout: 30_000 })
  const workspaceId = new URL(app.page.url()).searchParams.get("workspaceId")
  expect(workspaceId).toBeTruthy()
  const listed = await api(app, "/api/codevalanche/workspaces")
  const matches = listed.workspaces.filter((row: Json) => row.name === name)
  expect(matches).toHaveLength(1)
  expect(matches[0].id).toBe(workspaceId)
  await ownedPath(app, matches[0].rootDir)
  await expect(composerInput(app)).toBeVisible()
  return name
}
export async function closeIsGone(app: JourneyApp): Promise<boolean> {
  if (!app.isRunning()) return true
  try { return (await health(app)).visible === false } catch {
    if (!app.isRunning()) return true
    throw Error("Fereastra nu a fost confirmată închisă; simpla deconectare CDP nu este dovadă.")
  }
}
/** Native compare-and-swap writes only; the agent remains the sole server starter. */
export async function prepareServerFixture(app: JourneyApp, workspace: BaselineProject, code: string) {
  const fixture = await loadServerFixture(code)
  await ownedPath(app, workspace.rootDir)
  const dependencies = await copyViteFixtureDependencies(app.profileRoot, workspace.rootDir)
  const route = `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/files`
  for (const file of fixture.files) {
    await ownedPath(app, path.resolve(workspace.rootDir, file.path))
    const previous = await response(app, `${route}?${new URLSearchParams({ path: file.path })}`)
    let expectedPreviousContentSha256 = "absent"
    if (previous.status !== 404) {
      expect(previous.ok, "Fișierul existent trebuie citit înainte de înlocuire.").toBe(true)
      const content = object(previous.data).content
      expect(typeof content).toBe("string")
      expectedPreviousContentSha256 = createHash("sha256").update(content, "utf8").digest("hex")
    }
    await ownedPath(app, path.resolve(workspace.rootDir, file.path))
    await api(app, route, "PUT", { ...file, expectedPreviousContentSha256 })
    await expectFile(app, workspace, file.path, file.content)
  }
  return { ...fixture, dependencies }
}

export async function serverTask(app: JourneyApp, harness: Harness, code: string) {
  const workspace = await freshConversation(app, harness, code)
  const { marker } = await prepareServerFixture(app, workspace, code)
  await openConversation(app, workspace); await selectHarness(app, harness); await selectPermission(app, harness, "full")
  const prompt = `This test project already contains package.json, index.html with marker ${marker}, and all local Vite dependencies. Its existing dev script is exactly vite. Start this existing project through the application's normal managed project Preview workflow so the server survives your completed turn. Let the Preview manager allocate its ports. Do not install dependencies, edit files, scaffold anything, or start a separate unmanaged shell server. Leave Preview running and reply briefly after it responds.`
  await finish(app, await send(app, workspace, prompt), harness)
  const previewRoute = `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/preview`
  const firstSession = await api(app, previewRoute)
  const firstIdentity = managedServerIdentity(firstSession.session, workspace.id)
  const url = firstIdentity.url
  const reachable = async () => {
    const reply = await app.page.request.get(url, { timeout: 3000 })
    expect(reply.ok()).toBe(true); expect(await reply.text()).toContain(marker)
    return true
  }
  await expect.poll(reachable, { timeout: 15_000, intervals: [250, 500] }).toBe(true)
  await finish(app, await send(app, workspace, `Reply exactly SERVER_STILL_RUNNING_${code}. Leave the existing test dev server running; do not restart it.`), harness)
  const secondSession = await api(app, previewRoute)
  assertSameManagedServer(firstIdentity, managedServerIdentity(secondSession.session, workspace.id))
  await expect.poll(reachable, { timeout: 10_000 }).toBe(true)
  const session = await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/preview`)
  assertSameManagedServer(firstIdentity, managedServerIdentity(session.session, workspace.id))
  expect(session.session?.status, "Agentul trebuie să pornească Preview-ul gestionat, nu un proces orfan.").toBe("running")
  const previewUrl = new URL(session.session.url)
  expect(["127.0.0.1", "localhost", "[::1]"]).toContain(previewUrl.hostname)
  expect(previewUrl.port).toBe(String(firstIdentity.port))
  expect(previewUrl.protocol).toBe("http:")
  // The real browser owns navigation; read only a frame actually displaying this server.
  await expectManagedPreview(app.page, session.session.url, marker)
  // Stop only this project's managed preview after the two completed-turn observations.
  await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/preview`, "POST", { action: "stop" })
  return `Serverul ${harness} a răspuns după ambele ture și a fost afișat în Preview.`
}

export { ids }
