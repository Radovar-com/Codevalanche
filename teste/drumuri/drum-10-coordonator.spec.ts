import { expect, test } from '@playwright/test'
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { api, enterGuest, finish, history, ids, openConversation, project, readRun, selectPermission, send, type BaselineProject } from '../lib/user-journeys.ts'
import { report } from '../specs/areas/i.ts'
import { pas } from './pas.ts'

// Drumul 10 = „drumul 9 (Coordonator)” din lista lui Maintainer (24 nov 2026), o singură dată pe aplicația instalată:
// (1) Coordonatorul pornește un agent în folderul proiectului, sarcina se face o dată și raportul ajunge înapoi;
// (2) pornește doi agenți în paralel și amândoi raportează; (3) oprești un agent la mijloc, îl corectezi, reia de unde era;
// (4) închizi și redeschizi aplicația: proiectul, conversațiile și agenții sunt la loc.
// La fiecare pas cardul agentului spune adevărul. Coordonatorul rămâne pe modelul implicit; agenții pe Claude Haiku.
const RUNNING = new Set(['running', 'pending', 'waiting_approval', 'waiting_user_input'])
type Task = { conversationId: string; state: string; title?: string }

test('Coordonatorul: un agent, doi în paralel, oprire și corectură, repornire (Claude)', async ({}, info) => {
  test.setTimeout(45 * 60_000)
  const app = await StachetaApp.launch()
  const brokenPages: string[] = []
  const watchBroken = async (step: string) => {
    if (await app.page.getByText(/This page couldn.t load/i).count()) brokenPages.push(`${new Date().toISOString()} ${step}`)
  }
  try {
    await pas(info, app, 'Pornești aplicația', 'Ecranul principal se deschide', () => enterGuest(app))
    const coord = await pas(info, app, 'Deschizi Coordonatorul proiectului', 'Conversația Coordonatorului se deschide pe modelul implicit', async () => {
      const beta = await project(app, 'beta')
      const wroute = '/api/codevalanche/workspaces/' + encodeURIComponent(beta.id)
      const state = (await api(app, wroute + '/projects')).state
      const thread = state?.project?.mode === 'coordinator' ? state.threads?.[state.project.coordinatorThreadId] : null
      let conversationId: string | undefined = thread?.conversationId
      if (!conversationId) {
        conversationId = (await api(app, wroute + '/conversations', 'POST', { coordinator: true })).conversation.id
        await api(app, wroute + '/projects', 'POST', { action: 'open_coordinator', conversationId })
      }
      // Agenții lucrează direct în folderul proiectului ales (nu într-o copie), ca să se vadă că e folderul ales.
      const settings = (await api(app, wroute + '/projects')).state?.project?.settings
      if (settings?.useWorktrees) await api(app, wroute + '/projects', 'POST', { action: 'settings', expectedSettingsRevision: settings.revision, patch: { useWorktrees: false } })
      const w = { ...beta, conversationId: conversationId! }
      await openConversation(app, w)
      // Coordonatorul rămâne pe modelul implicit al lui Maintainer (nu se alege alt model); doar accesul complet, ca să nu ceară aprobări.
      await selectPermission(app, 'claude-code', 'full')
      return w
    })
    const route = `/api/codevalanche/workspaces/${encodeURIComponent(coord.id)}/projects`
    const tasks = async () => ((await api(app, route + '?view=overview')).view.tasks ?? []) as Task[]
    const card = async (conversationId: string) => (await tasks()).find(t => t.conversationId === conversationId)?.state ?? 'lipsa'
    const agentTexts = async (w: BaselineProject) => (await report(app, w)).filter(r => r.kind === 'agent').map(r => r.body)
    // Conversația Coordonatorului e lungă: raportul ei vine ca fereastră cu ultimele intrări plus totalul real.
    const coordReport = async () => {
      const r = (await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(coord.id)}/conversations/${encodeURIComponent(coord.conversationId)}/report`)).report
      const entries = r.entries as { kind: string; body: string }[]
      return { total: Number(r.entryTotal ?? entries.length), entries }
    }
    const coordTotal = async () => (await coordReport()).total
    const coordinatorSays = async (marker: string, since: number) => {
      const r = await coordReport()
      return r.entries.slice(Math.max(0, r.entries.length - (r.total - since))).some(e => e.kind === 'agent' && e.body.includes(marker))
    }
    const newAgents = async (before: Set<string>, count: number) => {
      let fresh: Task[] = []
      await expect.poll(async () => { fresh = (await tasks()).filter(t => !before.has(t.conversationId)); return fresh.length }, { timeout: 300_000, intervals: [2000] }).toBeGreaterThanOrEqual(count)
      return fresh.map(t => ({ ...coord, conversationId: t.conversationId }))
    }
    const settled = async (w: BaselineProject) => {
      await expect.poll(async () => {
        const rows = await history(app, w)
        if (!rows.length) return false
        for (const row of rows) if (RUNNING.has(String((await readRun(app, row.runId)).state?.status))) return false
        return true
      }, { timeout: 600_000, intervals: [2000] }).toBe(true)
    }
    const ask = async (prompt: string) => {
      await openConversation(app, coord)
      // Ca un om: aștepți să termine ce scrie (de ex. raportul agenților care tocmai au terminat) înainte să-i dai sarcina nouă.
      await expect.poll(async () => {
        const all = await history(app, coord); const rows = [...all.slice(0, 3), ...all.slice(-3)]
        for (const row of rows) if (RUNNING.has(String((await readRun(app, row.runId)).state?.status))) return false
        return true
      }, { timeout: 600_000, intervals: [2000] }).toBe(true)
      const said = await coordTotal()
      const runId = await send(app, coord, prompt)
      // Conversația Coordonatorului e lungă și lista de pe ecran e ferestruită, deci numărul de mesaje vizibile
      // nu crește; tura se urmărește prin starea ei reală și prin raportul conversației.
      let status = ''
      await expect.poll(async () => (status = String((await readRun(app, runId)).state?.status)), { timeout: 300_000, intervals: [1000] }).toMatch(/^(finished|failed|cancelled|interrupted)$/)
      expect(status, 'Tura Coordonatorului se încheie cu succes').toBe('finished')
      await expect.poll(coordTotal, { timeout: 30_000 }).toBeGreaterThan(said)
      await expect(app.page.getByTestId(ids.assistantMessage).last()).toBeVisible({ timeout: 15_000 })
      return said
    }

    // (1) Un agent, în folderul ales, o singură dată, raport înapoi.
    const file1 = path.join(coord.rootDir, 'coordonator-unu.txt')
    rmSync(file1, { force: true })
    let before = new Set((await tasks()).map(t => t.conversationId))
    let since1 = 0
    const one = await pas(info, app, '(1) Ceri Coordonatorului un agent', 'Apare un singur agent nou în proiect', async () => {
      since1 = await ask('Start exactly one agent now, on Claude with the Haiku model, with full access, working directly in the project folder (no separate copy). Give it exactly this task, word for word: "Create the file coordonator-unu.txt in your working folder containing exactly AGENT_UNU_GATA (no newline), then reply exactly AGENT_UNU_GATA." Do not do the task yourself. When the agent reports back, tell me its final line.')
      const [w] = await newAgents(before, 1)
      expect((await tasks()).filter(t => !before.has(t.conversationId)).length, 'un singur agent nou').toBe(1)
      return w!
    })
    await pas(info, app, '(1) Agentul face sarcina o dată, în folderul proiectului', 'Fișierul e în folderul proiectului, răspunsul apare o singură dată, cardul nu mai e „în lucru”', async () => {
      await settled(one)
      expect(readFileSync(file1, 'utf8')).toBe('AGENT_UNU_GATA')
      expect((await agentTexts(one)).filter(b => b.includes('AGENT_UNU_GATA')).length, 'răspunsul agentului (îl poate povesti, nu doar repeta), o singură dată').toBe(1)
      await expect.poll(() => card(one.conversationId), { timeout: 60_000 }).not.toBe('working')
      await watchBroken('(1) agent')
      return { card: await card(one.conversationId) }
    })
    await pas(info, app, '(1) Raportul ajunge la Coordonator', 'Coordonatorul spune rezultatul agentului', async () => {
      await expect.poll(() => coordinatorSays('AGENT_UNU_GATA', since1), { timeout: 600_000, intervals: [3000] }).toBe(true)
      await openConversation(app, coord)
      await expect(app.page.getByTestId(ids.assistantMessage).filter({ hasText: 'AGENT_UNU_GATA' }).first()).toBeVisible({ timeout: 30_000 })
      await watchBroken('(1) raport')
    })

    // (2) Doi agenți în paralel, amândoi raportează.
    before = new Set((await tasks()).map(t => t.conversationId))
    let since2 = 0
    const pair = await pas(info, app, '(2) Ceri doi agenți în paralel', 'Apar doi agenți noi care lucrează în același timp', async () => {
      since2 = await ask('Start two agents now, in parallel, both on Claude with the Haiku model, with full access, in the project folder. First agent, task word for word: "Reply exactly PARALEL_A. Do not use tools." Second agent, task word for word: "Reply exactly PARALEL_B. Do not use tools." Do not do the tasks yourself. When both report back, tell me both final lines.')
      const fresh = await newAgents(before, 2)
      expect(fresh.length, 'exact doi agenți noi').toBe(2)
      return fresh
    })
    await pas(info, app, '(2) Amândoi termină și raportează', 'Fiecare agent răspunde o dată; Coordonatorul le spune pe amândouă', async () => {
      for (const w of pair) await settled(w)
      const answers = (await Promise.all(pair.map(agentTexts))).map(list => list.map(b => b.trim()))
      expect(answers.flat().filter(b => b.includes('PARALEL_A')).length).toBe(1)
      expect(answers.flat().filter(b => b.includes('PARALEL_B')).length).toBe(1)
      await expect.poll(async () => (await coordinatorSays('PARALEL_A', since2)) && (await coordinatorSays('PARALEL_B', since2)), { timeout: 600_000, intervals: [3000] }).toBe(true)
      for (const w of pair) await expect.poll(() => card(w.conversationId), { timeout: 60_000 }).not.toBe('working')
      await watchBroken('(2)')
    })

    // (3) Oprești la mijloc, corectezi, reia de unde era. Progresul se vede pe disc: un fișier pas-N.txt la fiecare pas,
    // fiecare pas e o comandă separată cu o pauză, ca să fie timp de oprit la mijloc.
    const stepsDir = path.join(coord.rootDir, `reluare-${Date.now().toString(36)}`)
    const stepsMade = () => existsSync(stepsDir) ? readdirSync(stepsDir).map(f => /^pas-(\d+)\.txt$/u.exec(f)?.[1]).filter(Boolean).map(Number).sort((x, y) => x - y) : []
    before = new Set((await tasks()).map(t => t.conversationId))
    const long = await pas(info, app, '(3) Ceri un agent cu o sarcină lungă', 'Agentul pornește și lucrează pas cu pas', async () => {
      await ask(`Start exactly one agent now, on Claude with the Haiku model, with full access, in the project folder. Give it exactly this task, word for word: "Create the folder ${path.basename(stepsDir)} in your working folder. Then do 20 steps, one at a time, each as its own separate shell command, never batched: for N from 1 to 20, run sleep 6 and then create the file ${path.basename(stepsDir)}/pas-N.txt containing N. After the last step reply exactly PASI_GATA." Do not do the task yourself and do not wait for the agent.`)
      const [w] = await newAgents(before, 1)
      return w!
    })
    const stopped = await pas(info, app, '(3) Deschizi agentul și apeși Stop la mijloc', 'Tura se oprește, cardul nu mai e „în lucru”', async () => {
      await openConversation(app, long)
      let runId = ''
      await expect.poll(async () => {
        for (const row of (await history(app, long)).slice().reverse()) if ((await readRun(app, row.runId)).state?.status === 'running') { runId = row.runId; break }
        return runId
      }, { timeout: 300_000, intervals: [1000] }).not.toBe('')
      expect(await card(long.conversationId), 'cât lucrează, cardul e „în lucru”').toMatch(/working|queued/)
      await expect.poll(() => stepsMade().length, { timeout: 240_000, intervals: [500] }).toBeGreaterThanOrEqual(4)
      const stop = app.page.getByTestId(ids.stop)
      await expect(stop).toBeVisible({ timeout: 20_000 })
      await stop.click()
      await expect.poll(async () => (await readRun(app, runId)).state?.status, { timeout: 30_000 }).toBe('cancelled')
      await expect.poll(() => card(long.conversationId), { timeout: 60_000 }).not.toBe('working')
      await app.page.waitForTimeout(8000)
      const made = stepsMade()
      expect(made.at(-1)!, 'oprit la mijloc, nu la final').toBeLessThan(20)
      expect(made, 'pașii făcuți sunt la rând, fiecare o dată').toEqual(made.map((_, i) => i + 1))
      await watchBroken('(3) stop')
      return { last: made.at(-1)!, stoppedAt: Date.now(), card: await card(long.conversationId) }
    })
    await pas(info, app, '(3) Corectezi agentul și reia de unde era', 'Agentul continuă de la pasul următor, nu reface ce era gata, și termină', async () => {
      const id = await send(app, long, `Correction: you were stopped. Continue from where you stopped: create only the files that are still missing, up to pas-20.txt, one at a time as before but without the sleep. Do not recreate files that already exist. Begin your answer with the line CORECTIE_PRIMITA and end it with the line RELUARE_GATA.`)
      await finish(app, id, 'claude-code')
      const text = (await agentTexts(long)).at(-1) ?? ''
      expect(text.trim().startsWith('CORECTIE_PRIMITA'), text.slice(0, 200)).toBe(true)
      expect(text.trim().endsWith('RELUARE_GATA'), text.slice(-200)).toBe(true)
      expect(stepsMade(), 'toți cei 20 de pași, fiecare o dată').toEqual(Array.from({ length: 20 }, (_, i) => i + 1))
      const touched = stepsMade().filter(n => statSync(path.join(stepsDir, `pas-${n}.txt`)).mtimeMs > stopped.stoppedAt)
      expect(touched[0], `primul pas după corectură (oprit la ${stopped.last})`).toBe(stopped.last + 1)
      await expect.poll(() => card(long.conversationId), { timeout: 60_000 }).not.toBe('working')
      await watchBroken('(3) reluare')
      return { opritLa: stopped.last, reluatDeLa: touched[0] }
    })

    // (4) Închizi și redeschizi: totul e la loc.
    const snapshot = await pas(info, app, '(4) Notezi ce e pe ecran înainte să închizi', 'Agenții și conversațiile sunt notați', async () => ({
      tasks: (await tasks()).map(t => ({ id: t.conversationId, state: t.state })),
      coordinator: await coordTotal(),
      agents: Object.fromEntries(await Promise.all([one, ...pair, long].map(async w => [w.conversationId, (await agentTexts(w)).length] as const))),
    }))
    await pas(info, app, '(4) Închizi și redeschizi aplicația', 'Aplicația se deschide din nou', async () => { await app.restart(); await enterGuest(app) })
    await pas(info, app, '(4) Totul e la loc', 'Aceiași agenți cu aceleași stări, aceleași mesaje la Coordonator și la agenți', async () => {
      await expect.poll(async () => (await tasks()).length, { timeout: 60_000 }).toBe(snapshot.tasks.length)
      const now = await tasks()
      for (const row of snapshot.tasks) expect(now.find(t => t.conversationId === row.id)?.state, `cardul ${row.id}`).toBe(row.state)
      expect(await coordTotal()).toBe(snapshot.coordinator)
      for (const [id, count] of Object.entries(snapshot.agents)) expect((await agentTexts({ ...coord, conversationId: id })).length, `agentul ${id}`).toBe(count)
      await openConversation(app, coord)
      await expect(app.page.getByTestId(ids.assistantMessage).filter({ hasText: 'PARALEL_B' }).first()).toBeVisible({ timeout: 30_000 })
      await openConversation(app, long)
      await expect(app.page.getByTestId(ids.assistantMessage).last()).toContainText('RELUARE_GATA', { timeout: 30_000 })
      await watchBroken('(4)')
      return { carduri: now.length, aprobari: 'niciuna în drum (acces complet)' }
    })
    expect(brokenPages, '„This page couldn\'t load”').toEqual([])
    expect(existsSync(file1)).toBe(true)
  } finally { await app.stop() }
})
