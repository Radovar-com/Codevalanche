import { errors, expect, type Locator } from "@playwright/test"
import { composerInput, history, ids, readRun, type BaselineProject, type JourneyApp } from "./user-journeys.ts"
import { cereriAprobare, efecteInTranscript, livrariCaTure, SCOP_NEUTRU, linieFinala, primireMesaj, stareFir, TEXT_OPRIRE, turnBelongsTo, verdictTrimitere, type Observatie } from "./adevar-verdict.ts"

export { verdictDecizie, verdictTrimitere, type Fel, type FelDecizie, type Observatie, type ObservatieDecizie } from "./adevar-verdict.ts"

// The truth probe for one Send, on the real app. The verdict itself lives in adevar-verdict.ts.
/** The bubbles of the person's own messages that carry these exact words. */
export function buleCu(app: JourneyApp, text: string) {
  return app.page.getByTestId(ids.userMessage).filter({ visible: true }).filter({ hasText: text })
}

/** Conversația lungă desenează doar ultimele mesaje; cele vechi vin când omul urcă în fir (santinela de sus sau
 *  butonul „Show earlier”). Urcă pas cu pas până când bula cu `text` e pe ecran sau până când firul nu mai are
 *  nimic mai sus. `capat` spune unde s-a oprit: `gasit`, `sus` (tot firul e desenat și bula nu e), `neincarcat`
 *  (aplicația anunță mesaje vechi pe care nu le-a putut aduce) sau `blocat` (firul nu mai urcă, deși mai are). */
export async function aduPeEcran(app: JourneyApp, text: string, maxPasi = 80) {
  const page = app.page
  const pliat = page.getByTestId('studio-transcript-collapsed-history')
  const stare = async () => ({
    bule: await page.getByTestId(ids.userMessage).count(),
    pliate: await pliat.count() ? Number(await pliat.first().getAttribute('data-collapsed-turns') ?? 0) : 0,
    asteapta: await page.getByTestId('studio-transcript-history-loading').count() > 0,
    neincarcat: await page.getByTestId('studio-transcript-history-incomplete').count() > 0,
  })
  let pasi = 0, peLoc = 0, inainte = await stare()
  for (;;) {
    const visible = await buleCu(app, text).count()
    if (visible > 0) return { visible, pasi, capat: 'gasit' as const, ...inainte }
    if (inainte.neincarcat) return { visible, pasi, capat: 'neincarcat' as const, ...inainte }
    if (inainte.pliate === 0 && !inainte.asteapta) return { visible, pasi, capat: 'sus' as const, ...inainte }
    if (pasi >= maxPasi || peLoc >= 6) return { visible, pasi, capat: 'blocat' as const, ...inainte }
    const maiDevreme = page.getByTestId('studio-transcript-show-earlier')
    if (await maiDevreme.isVisible().catch(() => false)) await maiDevreme.click()
    else await pliat.first().scrollIntoViewIfNeeded().catch(() => undefined)
    try {
      const progress = await page.waitForFunction(({ userId, before }) => {
        const collapsed = document.querySelector('[data-testid="studio-transcript-collapsed-history"]')
        return document.querySelectorAll(`[data-testid="${userId}"]`).length !== before.bule
          || Number(collapsed?.getAttribute('data-collapsed-turns') ?? 0) !== before.pliate
          || Boolean(document.querySelector('[data-testid="studio-transcript-history-incomplete"]')) !== before.neincarcat
          || Boolean(document.querySelector('[data-testid="studio-transcript-history-loading"]')) !== before.asteapta
      }, { userId: ids.userMessage, before: inainte }, { timeout: 500 })
      await progress.dispose()
    } catch (error) {
      if (!(error instanceof errors.TimeoutError)) throw error
    }
    pasi += 1
    const acum = await stare()
    peLoc = acum.bule === inainte.bule && acum.pliate === inainte.pliate
      && acum.asteapta === inainte.asteapta && acum.neincarcat === inainte.neincarcat ? peLoc + 1 : 0
    inainte = acum
  }
}

/** A reason the screen gives right now (a refusal, a banner), or null. */
async function motivPeEcran(app: JourneyApp): Promise<string | null> {
  const texts = await app.page.locator('[role="alert"], [role="status"]').filter({ visible: true }).allInnerTexts().catch(() => [] as string[])
  const reason = texts.map(text => text.trim()).filter(Boolean).join(" · ")
  return reason || null
}

/**
 * Types `text`, presses Send once, then waits until the Send has settled one way or the other (up to
 * `asteaptaMs`) and returns what the three sources say, plus the new turn when there is exactly one.
 */
export type FelTrimitere = "click" | "enter" | "dublu-click" | "enter-click"

export async function trimiteSiObserva(
  app: JourneyApp,
  workspace: Pick<BaselineProject, "rootDir" | "id" | "conversationId">,
  text: string,
  asteaptaMs = 45_000,
  felTrimitere: FelTrimitere = "click",
  resolveazaConversatia = async () => workspace.conversationId,
) {
  const before = new Set((await history(app, workspace)).map(row => row.runId))
  await composerInput(app).fill(text)
  const submit = app.page.getByTestId(ids.send).first()
  if (felTrimitere === "click") await submit.click()
  if (felTrimitere === "enter") await composerInput(app).press("Enter")
  if (felTrimitere === "dublu-click") await submit.dblclick()
  if (felTrimitere === "enter-click") {
    const box = await submit.boundingBox()
    if (!box) throw Error("Butonul Send nu are o poziție vizibilă.")
    await composerInput(app).press("Enter")
    await app.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  }
  const observa = async (): Promise<Observatie & { runIds: string[] }> => {
    const conversationId = await resolveazaConversatia()
    const runIds = (await history(app, { ...workspace, conversationId })).filter(row => !before.has(row.runId)).map(row => row.runId)
    const casuta = await composerInput(app).inputValue().catch(async () => await composerInput(app).innerText().catch(() => ""))
    return { ecran: { casuta, bule: await buleCu(app, text).count(), motiv: await motivPeEcran(app) }, agent: { tureNoi: runIds.length }, runIds }
  }
  let last = await observa()
  // Settled: it went and the screen caught up, or it went twice. Otherwise keep reading until the time is up.
  await expect.poll(async () => {
    last = await observa()
    return last.agent.tureNoi > 1 || (last.agent.tureNoi === 1 && last.ecran.bule >= 1 && !last.ecran.casuta.trim())
  }, { timeout: asteaptaMs, intervals: [250, 500, 1000] }).toBe(true).catch(() => undefined)
  const { runIds, ...observatie } = last
  return { observatie, before, runIds, runId: runIds.length === 1 ? runIds[0]! : null, ...verdictTrimitere(observatie) }
}

/** What the screen and the agent say about a decision the agent waits on, right now. */
export async function observaDecizia(app: JourneyApp, runId: string): Promise<import("./adevar-verdict.ts").ObservatieDecizie> {
  const state = (await readRun(app, runId)).state
  return {
    ecran: { carduri: await app.page.getByTestId(ids.approvalCard).filter({ visible: true }).count() },
    agent: { inAsteptare: [...(state?.pendingApprovalIds ?? [])].map(String), stare: String(state?.status ?? "") },
  }
}

/** The approval as the screen and the asking turn show it: the card, its words, the turn's own requests. */
export async function observaAprobarea(app: JourneyApp, runId: string): Promise<import("./adevar-verdict.ts").ObservatieAprobare> {
  const run = await readRun(app, runId)
  const cards = app.page.getByTestId(ids.approvalCard).filter({ visible: true })
  const carduri = await cards.count()
  // What the card says it would do (the file or the command): that names the request for the person.
  // Line breaks are the window's wrapping, not part of the name.
  const preview = carduri ? await cards.first().locator(".cv-decision-code").allInnerTexts() : []
  const words = preview.length ? preview : carduri ? await cards.first().locator(".cv-decision-evidence").allInnerTexts() : []
  const text = words.join(" ").split(/\s+/u).join("")
  const { cerute, respinse } = cereriAprobare(run.events ?? [])
  return { carduri, text, stare: String(run.state?.status ?? ""), inAsteptare: [...(run.state?.pendingApprovalIds ?? [])].map(String), cerute, respinse }
}

type StareMartor = import("./adevar-verdict.ts").StareMartor

const STARI_CARD: Record<string, StareMartor> = {
  queued: "queued", working: "running", waiting: "approval", done: "finished",
  verified: "finished", stopped: "stopped", error: "failed",
}
const STARI_AGENT: Record<string, StareMartor> = {
  running: "running", waiting_approval: "approval", cancelled: "stopped",
  finished: "finished", failed: "failed",
}

export async function observaStarea(app: JourneyApp, w: BaselineProject, runId: string | null, final: string) {
  const row = app.page.getByTestId("sidebar-conversation-card")
    .and(app.page.locator(`[data-codevalanche-sidebar-row=${JSON.stringify(w.conversationId)}]`))
  const sidebar = await row.filter({ visible: true }).locator(".cv-sbc-slot[data-status]").evaluateAll(nodes =>
    nodes.length === 1 ? nodes[0]!.getAttribute("data-status") : null)
  const tasks = await row.filter({ visible: true }).and(app.page.getByTestId("sidebar-project-tasks").locator("a"))
    .locator(".cv-sbc-slot[data-status]").evaluateAll(nodes =>
      nodes.length === 1 ? nodes[0]!.getAttribute("data-status") : null)
  const band = await app.page.getByTestId("agent-band").filter({ visible: true }).evaluateAll(nodes =>
    nodes.length === 1 ? nodes[0]!.getAttribute("data-band") : null)
  const approval = await app.page.getByTestId(ids.approvalCard).filter({ visible: true }).count()
  const stop = await app.page.getByTestId(ids.stop).filter({ visible: true }).count()
  const stopped = await app.page.getByText(TEXT_OPRIRE).filter({ visible: true }).count()
  const completed = (await app.page.getByTestId(ids.assistantBody).filter({ visible: true }).allInnerTexts()).filter(text => linieFinala(text, final)).length
  // The thread's own state: its controls and the state its last answer carries, not the model's wording.
  const answers = app.page.getByTestId(ids.assistantMessage).filter({ visible: true })
  const raspunsuri = await answers.count()
  const stareRaspuns = raspunsuri ? await answers.last().getAttribute("data-run-status") : null
  const trimiteVizibil = await app.page.getByTestId(ids.send).filter({ visible: true }).count() > 0
  const fir = stareFir({ aprobari: approval, banda: band, stop, opritVizibil: stopped, stareRaspuns, raspunsuri, trimiteVizibil, marcajFinal: completed })
  const status = runId ? (await readRun(app, runId)).state?.status : null
  return {
    ecran: { bara: STARI_CARD[sidebar ?? ""] ?? "unknown", tasks: STARI_CARD[tasks ?? ""] ?? "unknown", fir },
    agent: STARI_AGENT[status ?? ""] ?? "unknown",
    brut: { sidebar, tasks, band, approval, stop, stopped, completed, stareRaspuns, raspunsuri, trimiteVizibil, status },
  }
}

/**
 * Opens the project's Coordinator. By default the project first gets a neutral Goal: the owner's first
 * message becomes the Goal every agent reads, and a command there makes agents start helpers of their own
 * (see SCOP_NEUTRU). Pass `scop: null` only in the journey that measures exactly that.
 */
export async function pregatesteCoordonator(app: JourneyApp, optiuni: { scop?: string | null } = {}) {
  const { project, api, openConversation, selectPermission, send } = await import("./user-journeys.ts")
  const w = await project(app, "beta")
  const route = `/api/codevalanche/workspaces/${encodeURIComponent(w.id)}`
  const conversationId = (await api(app, route + "/conversations", "POST", { coordinator: true })).conversation.id as string
  await api(app, route + "/projects", "POST", { action: "open_coordinator", conversationId })
  const coord = { ...w, conversationId }
  await openConversation(app, coord)
  await selectPermission(app, "claude-code", "full")
  const scop = optiuni.scop === undefined ? SCOP_NEUTRU : optiuni.scop
  if (scop !== null) {
    const runId = await send(app, coord, scop)
    await expect.poll(async () => String((await readRun(app, runId)).state?.status), { timeout: 180_000, intervals: [500, 1000] }).toMatch(/^(finished|failed|cancelled|interrupted)$/u)
  }
  return coord
}

/** The agents the project has now, as the Coordinator's own overview lists them. */
export async function agentiProiect(app: JourneyApp, coord: Pick<BaselineProject, "id">) {
  const { api } = await import("./user-journeys.ts")
  const view = (await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(coord.id)}/projects?view=overview`)).view
  return (view.tasks ?? []) as { conversationId: string; title: string }[]
}

export async function agentDelegat(app: JourneyApp, coord: BaselineProject, prompt: string) {
  const { api, send } = await import("./user-journeys.ts")
  const route = `/api/codevalanche/workspaces/${encodeURIComponent(coord.id)}/projects?view=overview`
  const tasks = async () => ((await api(app, route)).view.tasks ?? []) as { conversationId: string; title: string; worktreePath?: string | null }[]
  const before = new Set((await tasks()).map(task => task.conversationId))
  await send(app, coord, prompt)
  let fresh: Awaited<ReturnType<typeof tasks>> = []
  await expect.poll(async () => (fresh = (await tasks()).filter(task => !before.has(task.conversationId))).length, {
    timeout: 120_000, intervals: [250, 500, 1000],
  }).toBeGreaterThan(0)
  expect(fresh, "un singur agent delegat").toHaveLength(1)
  return {
    workspace: { ...coord, conversationId: fresh[0]!.conversationId, conversationTitle: fresh[0]!.title },
    worktreePath: fresh[0]!.worktreePath,
  }
}

export async function turaDelegata(app: JourneyApp, w: BaselineProject) {
  let runId = ""
  await expect.poll(async () => {
    const rows = await history(app, w)
    expect(rows.length, "o singură tură pentru agentul delegat").toBeLessThanOrEqual(1)
    runId = rows[0]?.runId ?? ""
    return runId
  }, { timeout: 120_000, intervals: [250, 500, 1000] }).not.toBe("")
  return runId
}

export async function comportamentUrmarire(app: JourneyApp, mod: "queue" | "steer") {
  const { api } = await import("./user-journeys.ts")
  await app.page.getByTestId(ids.settingsOpen).or(app.page.getByTestId(ids.sidebar).getByRole("button", { name: /^(Settings|Setări)$/u })).filter({ visible: true }).first().click()
  await app.page.locator("#codevalanche-settings-tab-general").click()
  await app.page.getByTestId("codevalanche-composer-follow-up-behavior").click()
  await app.page.getByRole("option", { name: mod === "queue" ? /^(Queue|Pune la coadă)$/u : /^(Steer|Direcționează)$/u }).click()
  await expect.poll(async () => (await api(app, "/api/codevalanche-desktop/settings")).settings.composer.followUpBehavior).toBe(mod)
}

export async function ecranIndrumare(app: JourneyApp, text: string, prinCoordonator: boolean) {
  const source = app.page.getByTestId("from-coordinator-box").filter({ visible: true, hasText: text })
  const bare = buleCu(app, text).filter({ hasNot: app.page.getByTestId("from-coordinator-box") })
  const sources = await source.allInnerTexts()
  const phases = await app.page.locator("[data-mid-run-phase]").filter({ hasText: text, visible: true }).evaluateAll(nodes =>
    nodes.map(node => node.getAttribute("data-mid-run-phase")))
  return {
    bule: await bare.count() + sources.length,
    sursaVizibila: !prinCoordonator || sources.length === 1 && /From Coordinator|De la Coordonator/iu.test(sources[0]!),
    blocat: phases.some(phase => ["checking", "held"].includes(phase ?? "")),
    coadaVizibila: phases.includes("waiting") || sources.some(value => /for its next turn|pentru tura următoare/iu.test(value)),
    phases,
  }
}

export async function observaIndrumarea(app: JourneyApp, w: BaselineProject, runId: string, text: string, prinCoordonator: boolean) {
  const ecran = await ecranIndrumare(app, text, prinCoordonator)
  const runs = (await history(app, w)).map(row => row.runId)
  const { turnPrompt } = await import("./user-journeys.ts")
  const followUps = await Promise.all(runs.filter(id => id !== runId).map(async id => {
    const run = await readRun(app, id)
    return { cuvinte: turnPrompt(run), stare: String(run.state?.status ?? "") }
  }))
  // Only turns started with the correction's words are deliveries; the CLI's own turns and the app's resume are not.
  const livrari = livrariCaTure(followUps, text)
  return {
    ...ecran,
    ...livrari,
    stare: (await readRun(app, runId)).state?.status,
    runs,
  }
}

/**
 * One choice on the agent's question card. Since 26 Nov 2026 a single-choice option is a radio (several: a checkbox)
 * whose name is its label followed by the agent's description ("ROSU Scrie ROSU în …"); before, it was a button
 * named by the label alone. Both are matched by the label at the start of the name.
 */
export function optiuneIntrebare(scope: Pick<Locator, "getByRole">, label: string) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
  const name = new RegExp("^" + escaped + "(?:\\s|$)", "u")
  return scope.getByRole("radio", { name }).or(scope.getByRole("checkbox", { name })).or(scope.getByRole("button", { name }))
}

export async function observaIntrebarea(app: JourneyApp, runId: string, prompt: string, optiuni: string[]) {
  const run = await readRun(app, runId)
  const q = run.state?.pendingUserQuestion
  // The timeline also prints the prompt outside the actionable form.
  const cards = app.page.locator(".cv-decision-form").filter({ visible: true, has: app.page.getByText(prompt, { exact: true }) })
  const optiuniVizibile = []
  for (const option of optiuni) {
    const count = await optiuneIntrebare(cards, option).filter({ visible: true }).count()
    optiuniVizibile.push(...Array.from({ length: count }, () => option))
  }
  return {
    stare: run.state?.status ?? "",
    cerere: q?.status === "waiting" ? q.requestId : null,
    intrebari: q?.questions.map(item => JSON.stringify([item.id, item.prompt, item.options.map(option => [option.id, option.label])])) ?? [],
    evenimenteCerere: (run.events ?? []).filter(event => event.kind === "user_question.requested").length,
    carduri: await cards.count(),
    optiuniVizibile,
  }
}

export async function conversatiiSalvate(app: JourneyApp, w: BaselineProject) {
  const { api } = await import("./user-journeys.ts")
  const route = `/api/codevalanche/workspaces/${encodeURIComponent(w.id)}`
  const list = (await api(app, route + "/conversations?archived=include")).conversations as { id: string; title: string }[]
  return Promise.all(list.map(async conversation => {
    const report = (await api(app, route + `/conversations/${encodeURIComponent(conversation.id)}/report`)).report
    const entries = report.entries as { kind: string; body: string }[]
    expect(report.entriesTruncated, "martor complet pentru conversația de probă").not.toBe(true)
    const runs = await history(app, { ...w, conversationId: conversation.id })
    const states = await Promise.all(runs.map(async row => (await readRun(app, row.runId)).state))
    states.sort((a, b) => (b?.startedAt ?? "").localeCompare(a?.startedAt ?? ""))
    return { ...conversation, mesaje: entries.map(row => JSON.stringify([row.kind, row.body])), stare: states[0]?.status ?? "idle" }
  }))
}

export async function observaOprirea(app: JourneyApp, runId: string) {
  return {
    stareAgent: (await readRun(app, runId)).state?.status ?? "",
    stopVizibil: await app.page.getByTestId(ids.stop).isVisible(),
    stareOpritVizibila: await app.page.getByText(TEXT_OPRIRE).first().isVisible(),
  }
}

export async function observaCoada(app: JourneyApp, w: BaselineProject, exclude: Set<string>, markers: string[]) {
  const markerOf = (body: string) => markers.find(marker => body.includes(marker))
  const mapped = (texts: string[]) => texts.map(markerOf).filter((value): value is string => Boolean(value))
  const rows = await app.page.getByTestId("studio-queued-follow-up-row").filter({ visible: true }).allInnerTexts()
  const queuedBubbles = await app.page.getByTestId("codevalanche-queued-message").filter({ visible: true }).allInnerTexts()
  const bule = mapped(await app.page.getByTestId(ids.userMessage).filter({ visible: true }).allInnerTexts())
  const runs = (await history(app, w)).filter(row => !exclude.has(row.runId))
  const states = await Promise.all(runs.map(async row => (await readRun(app, row.runId)).state))
  states.sort((a, b) => (a?.startedAt ?? "").localeCompare(b?.startedAt ?? ""))
  const ture = states.map(state => ({
    id: state?.runId,
    prompt: markerOf(state?.workspace?.queueRequest?.displayPrompt ?? "") ?? null,
    stare: state?.status ?? "",
    startedAt: state?.startedAt,
  }))
  return { coadaCurenta: mapped(rows.length ? rows : queuedBubbles), bule, ture }
}

export function raspunsNativ(run: Awaited<ReturnType<typeof readRun>>) {
  const answers = (run.events ?? []).flatMap(event => {
    if (event.kind !== "tool.resolved") return []
    const payload = event.payload as { toolCallId?: string; output?: { assistantMessage?: string; nativeFinalAnswer?: { toolCallId?: string } } }
    const text = payload.output?.assistantMessage
    if (typeof text !== "string" || !payload.toolCallId || payload.output?.nativeFinalAnswer?.toolCallId !== payload.toolCallId) return []
    return [text]
  })
  return answers
}

export async function conversatiiProiect(app: JourneyApp, workspace: Pick<BaselineProject, "id">) {
  const { api } = await import("./user-journeys.ts")
  return (await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/conversations?archived=include`)).conversations as { id: string; title: string }[]
}

export async function sarcinaNoua(app: JourneyApp, w: BaselineProject) {
  const { openConversation } = await import("./user-journeys.ts")
  await openConversation(app, w)
  await app.page.getByTestId("sidebar-focus-new-task").click()
  await expect.poll(() => new URL(app.page.url()).searchParams.get("conversationId")).toBe("draft-new")
  return { ...w, conversationId: "draft-new" }
}

export async function observatieMarcaj(app: JourneyApp, w: BaselineProject, marker: string, allowed: ReadonlySet<string>) {
  const rows = (await history(app, w)).filter(row => !allowed.has(row.runId))
  const reads = await Promise.all(rows.map(async row => [row.runId, await readRun(app, row.runId)] as const))
  const answers = reads.map(([id, run]) => ({ id, status: run.state?.status, text: raspunsNativ(run) }))
  const matching = answers.filter(answer => answer.status === "finished" && answer.text.some(text => text.trim() === marker))
  return {
    matching: matching.map(answer => answer.id),
    anulateDupaCerere: reads.filter(([, run]) => run.state?.status === "cancelled" && run.events?.some(event => event.kind === "run.cancel.requested")).map(([id]) => id),
    efecte: matching.flatMap(answer => answer.text).filter(text => text.trim() === marker).length,
    tureStraine: answers.filter(answer => answer.text.length && !answer.text.some(text => text.includes(marker))).length,
    pending: answers.some(answer => !["finished", "failed", "cancelled", "interrupted"].includes(answer.status ?? "")),
  }
}

/** The agent's whole words in a turn, as the turn recorded them at its end. */
export function transcriptNativ(run: Awaited<ReturnType<typeof readRun>>): string {
  return (run.events ?? []).flatMap(event => {
    if (event.kind !== "tool.resolved") return []
    const output = (event.payload as { output?: { assistantTranscript?: unknown; assistantMessage?: unknown } }).output
    const words = typeof output?.assistantTranscript === "string" ? output.assistantTranscript : output?.assistantMessage
    return typeof words === "string" ? [words] : []
  }).join("\n")
}

/**
 * Reads every turn of the conversation once and says how the sent message was received: as a turn of its
 * own, as a Steer inside a running turn, or not at all. `ture` lists the turns that count for it.
 */
export async function observatiePrimire(app: JourneyApp, w: BaselineProject, text: string, marker: string) {
  const { turnPrompt } = await import("./user-journeys.ts")
  const rows = await history(app, w)
  const reads = await Promise.all(rows.map(async row => {
    const run = await readRun(app, row.runId)
    return { id: row.runId, cuvinte: turnPrompt(run), transcript: transcriptNativ(run), stare: String(run.state?.status ?? "") }
  }))
  const primire = primireMesaj(reads, text, marker)
  return { ...primire, ture: reads.filter(tura => turnBelongsTo(tura.cuvinte, text) === "this" || efecteInTranscript(tura.transcript, marker) > 0).map(tura => tura.id) }
}

export async function ecranAlegere(app: JourneyApp, w: BaselineProject) {
  const model = app.page.getByTestId(ids.modelTrigger).filter({ visible: true }).first()
  const permission = app.page.getByTestId(ids.permissionTrigger).filter({ visible: true }).first()
  const row = app.page.getByTestId("sidebar-conversation-card")
    .and(app.page.locator(`[data-codevalanche-sidebar-row=${JSON.stringify(w.conversationId)}]`))
  const place = row.getByTestId("sidebar-card-branch").filter({ visible: true })
  const environment = app.page.getByTestId("codevalanche-composer-environment-picker").filter({ visible: true })
  const folder = await place.evaluateAll(nodes => nodes[0]?.getAttribute("title") ?? null)
    ?? await environment.evaluateAll(nodes => nodes[0]?.getAttribute("title") ?? null)
  return {
    model: await model.isVisible() ? await model.innerText() : null,
    explicatie: await model.isVisible() ? await model.getAttribute("aria-label") : null,
    permisiune: await permission.isVisible() ? await permission.getAttribute("data-permission-mode") : null,
    folder,
    proiect: (await app.page.getByTestId("sidebar-focus-head").filter({ visible: true }).locator(".cv-sb-focus-name").allInnerTexts())[0]?.trim() ?? null,
  }
}

export async function agentAlegere(app: JourneyApp, runId: string) {
  const { recordedPermission } = await import("./user-journeys.ts")
  const run = await readRun(app, runId)
  const state = run.state
  const choice = state?.engine?.modelChoice
  const input = (run.events ?? []).filter(event => event.kind === "tool.requested").map(event =>
    (event.payload as { input?: { workspaceRoot?: unknown; cwd?: unknown } }).input)
  const actual = input.map(item => item?.cwd ?? item?.workspaceRoot).find(value => typeof value === "string")
  return {
    harness: choice?.harnessId ?? null,
    model: choice?.modelId ?? null,
    cont: choice?.connectionId ?? null,
    permisiune: recordedPermission(run),
    folder: typeof actual === "string" ? actual : null,
    rootRef: state?.workspace?.rootRef ?? null,
    stare: state?.status,
  }
}

export async function raspunsPeEcran(app: JourneyApp, marker: string) {
  const bubbles = app.page.getByTestId(ids.assistantMessage).filter({ visible: true })
  // The answer is the last bubble that carries the marker. The app also writes its own notes in the thread
  // as bubbles: on the rebuilt 1.1.75 "Claude Code is close to its seven day limit..." came after the
  // answer, and reading simply "the last bubble" called a kept answer not kept.
  const answers = bubbles.filter({ hasText: marker })
  const last = (await answers.count() > 0 ? answers : bubbles).last().getByTestId(ids.assistantBody)
  return {
    ultimul: (await last.allInnerTexts()).join("\n"),
    bule: await bubbles.filter({ hasText: marker }).count(),
  }
}
