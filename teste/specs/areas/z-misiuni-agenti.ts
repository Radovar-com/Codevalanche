// Zona Z — agenții din Misiuni, conduși de „modelul local fals” (z-model-fals.ts).
// Modelul fals este și Coordonatorul (cheamă unealta missions_start_agents), și fiecare agent (scrie un fișier cu Write).
// Așa testul știe dinainte exact ce trebuie să facă fiecare agent, fără model real și fără cost.
import { expect } from '@playwright/test'
import fs from 'node:fs/promises'
import { finish, openConversation, selectPermission, send, type BaselineProject, type JourneyApp } from '../../lib/user-journeys'
import { call, codeOf } from './z-comun'
import { expectLocalIds, useLocal } from './z-local'
import { chooseFakeModel, fakeModel, type FakeModel, type Reply, type Script, type Turn } from './z-model-fals'
import { mission, missionRoute } from './e'

/** Ce face un agent: `normal` scrie fișierul; `hang` nu răspunde; `cut` taie răspunsul; `error` dă 500; `slow` scrie după `delayMs`. */
export type AgentPlan = { title: string; file: string; content: string; behavior?: 'normal' | 'hang' | 'cut' | 'error' | 'slow'; delayMs?: number }
export type Task = { assignmentId: string; assignmentRevision: number; title: string; state: string; unread: boolean; summary: string | null; conversationId: string; nativeWorking: boolean }

const userText = (turn: Turn) => turn.messages.filter(m => m?.role === 'user').map(m => typeof m.content === 'string' ? m.content
  : Array.isArray(m.content) ? m.content.map((p: any) => p?.type === 'text' ? p.text : '').join('\n') : '').join('\n')
export const marker = (plan: AgentPlan) => `AGENT-TEST:${plan.title}`

/** Scenariul complet al unei misiuni: Coordonatorul pornește agenții din `plans`, fiecare agent își face treaba. */
export function missionScript(plans: AgentPlan[], written: Map<string, string>, fallbackRoot: string): Script {
  return (turn, h) => {
    const start = h.toolNamed('missions_start_agents')
    if (start) { // Coordonatorul: are uneltele Misiunilor; pornește agenții o singură dată, apoi doar răspunde
      const already = turn.messages.some(m => m?.role === 'assistant' && Array.isArray(m.content) && m.content.some((b: any) => b?.type === 'tool_use' && b.name === start))
      return already || h.hasToolResult() ? { text: `Am pornit ${plans.length} agenți.` }
        : { tool: { name: start, input: { agents: plans.map(p => ({ title: p.title, instructions: `${marker(p)}. Creează fișierul ${p.file}.` })) } } }
    }
    const text = userText(turn)
    const plan = plans.find(p => text.includes(marker(p)))
    if (!plan) return { text: 'Nu știu ce agent sunt.' }
    if (h.hasToolResult()) return { text: `Gata: ${plan.title} a scris ${plan.file}.` }
    if (plan.behavior === 'hang') return { hang: true }
    if (plan.behavior === 'cut') return { cut: `Încep ${plan.title} și mă opresc brusc` }
    if (plan.behavior === 'error') return { status: 500 }
    const write = h.toolNamed('Write')
    if (!write) return { text: 'Agentul nu a primit unealta Write.' }
    const root = (h.workingDirectory() ?? fallbackRoot).replace(/[\\/]+$/u, '')
    const file_path = `${root}${root.includes('\\') ? '\\' : '/'}${plan.file}`
    written.set(plan.title, file_path)
    const reply: Reply = { tool: { name: write, input: { file_path, content: plan.content } } }
    return plan.behavior === 'slow' ? { delay: plan.delayMs ?? 15_000, then: reply } : reply
  }
}

export type LocalMission = { w: BaselineProject; fake: FakeModel; written: Map<string, string>; coordinatorRunId: string }

/** Creează o misiune nouă, o leagă de modelul local fals, cu Acces complet, și trimite Coordonatorului primul mesaj. */
export async function startLocalMission(app: JourneyApp, code: string, plans: AgentPlan[]): Promise<LocalMission> {
  const written = new Map<string, string>()
  const w = await mission(app, code)
  const fake = await fakeModel(code, missionScript(plans, written, w.rootDir))
  await useLocal(app, 'lmstudio', `${fake.base}/v1`)
  await expectLocalIds(app, 'lmstudio', [fake.modelId])
  await openConversation(app, w)
  await chooseFakeModel(app, fake)
  await selectPermission(app, 'claude-code', 'full')
  const coordinatorRunId = await send(app, w, `Pornește agenții de test ${code}.`)
  await finish(app, coordinatorRunId, 'claude-code')
  return { w, fake, written, coordinatorRunId }
}

export async function view(app: JourneyApp, w: BaselineProject, name: 'overview' | 'library' | 'usage') {
  const r = await call(app, `${missionRoute(w)}?${new URLSearchParams({ view: name, conversationId: w.conversationId })}`)
  expect(r.status, `${name}: ${codeOf(r.data)}`).toBe(200)
  return r.data?.view ?? r.data
}
export async function tasks(app: JourneyApp, w: BaselineProject): Promise<Task[]> { return ((await view(app, w, 'overview'))?.tasks ?? []) as Task[] }
export async function taskOf(app: JourneyApp, w: BaselineProject, title: string) {
  const found = (await tasks(app, w)).filter(t => t.title === title)
  expect(found, `Un singur task „${title}”.`).toHaveLength(1)
  return found[0]
}
/** Așteaptă până când taskul ajunge într-una din stările cerute. */
export async function waitTask(app: JourneyApp, w: BaselineProject, title: string, states: string[], timeout = 150_000) {
  let last: Task | undefined
  await expect.poll(async () => {
    last = (await tasks(app, w)).find(t => t.title === title)
    return last?.state ?? 'absent'
  }, { timeout, intervals: [500, 1000, 2000], message: `Taskul „${title}” trebuie să ajungă în ${states.join('/')}.` }).toMatch(new RegExp(`^(${states.join('|')})$`, 'u'))
  return last!
}
export async function taskAction(app: JourneyApp, w: BaselineProject, task: Pick<Task, 'assignmentId' | 'assignmentRevision'>, taskAction: string, revision = task.assignmentRevision) {
  return call(app, missionRoute(w), 'POST', { conversationId: w.conversationId, action: 'task', assignmentId: task.assignmentId, taskAction, expectedTaskRevision: revision })
}
/** Refuz curat: 4xx, codul cerut, niciodată 500. */
export function expectRefused(r: { status: number; data: any }, code: string | RegExp, what: string) {
  expect([400, 404, 409, 413, 422], `${what}: stare ${r.status}`).toContain(r.status)
  expect(r.data?.ok, what).not.toBe(true)
  if (typeof code === 'string') expect(codeOf(r.data), what).toBe(code); else expect(codeOf(r.data), what).toMatch(code)
}
export async function readOrNull(file: string | undefined) {
  if (!file) return null
  try { return await fs.readFile(file, 'utf8') } catch { return null }
}
