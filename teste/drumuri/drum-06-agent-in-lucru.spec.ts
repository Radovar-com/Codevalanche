import { expect, test } from '@playwright/test'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { api, enterGuest, finish, history, openConversation, project, readRun, selectHarness, selectPermission, send } from '../lib/user-journeys.ts'
import { pas } from './pas.ts'

// Drumul 6 (1.1.73.10, cerut de Maintainer pe 23 nov): un agent pornit de Coordonator arată „în lucru”
// fără întrerupere cât timp tura lui rulează și nu e arătat terminat cât tura e activă.
// Paza de regresie pentru reparația din 1.1.73.6 (agent Idle cu tură activă → „în lucru”).
const RUNNING = new Set(['running', 'pending', 'waiting_approval', 'waiting_user_input'])

test('Agentul pornit de Coordonator rămâne „în lucru” până termină cu adevărat (Claude)', async ({}, info) => {
  test.setTimeout(20 * 60_000)
  const app = await StachetaApp.launch()
  try {
    await pas(info, app, 'Pornești aplicația', 'Ecranul principal se deschide', () => enterGuest(app))
    const coord = await pas(info, app, 'Deschizi Coordonatorul proiectului', 'Conversația Coordonatorului se deschide', async () => {
      const beta = await project(app, 'beta')
      const wroute = '/api/codevalanche/workspaces/' + encodeURIComponent(beta.id)
      const state = (await api(app, wroute + '/projects')).state
      const thread = state?.project?.mode === 'coordinator' ? state.threads?.[state.project.coordinatorThreadId] : null
      let conversationId: string | undefined = thread?.conversationId
      if (!conversationId) {
        conversationId = (await api(app, wroute + '/conversations', 'POST', { coordinator: true })).conversation.id
        await api(app, wroute + '/projects', 'POST', { action: 'open_coordinator', conversationId })
      }
      const w = { ...beta, conversationId: conversationId! }
      await openConversation(app, w)
      await selectHarness(app, 'claude-code')
      await selectPermission(app, 'claude-code', 'full')
      return w
    })
    const route = `/api/codevalanche/workspaces/${encodeURIComponent(coord.id)}/projects`
    const tasks = async () => ((await api(app, route + '?view=overview')).view.tasks ?? []) as { conversationId: string; state: string; title?: string }[]
    const before = new Set((await tasks()).map(t => t.conversationId))
    const agent = await pas(info, app, 'Ceri Coordonatorului un agent cu o sarcină lungă', 'Apare un agent nou care lucrează', async () => {
      await send(app, coord, 'Start exactly one agent now, on Claude, with full access, and give it exactly this task, word for word: "Write 120 long numbered paragraphs about testing a fictional calculator, then end with the line LUCRU_GATA. Do not use tools. Do not modify files. Do not finish early." Do not do the task yourself and do not wait for the agent.')
      let conversationId = ''
      await expect.poll(async () => {
        conversationId = (await tasks()).find(t => !before.has(t.conversationId))?.conversationId ?? ''
        return conversationId
      }, { timeout: 300_000, intervals: [2000] }).not.toBe('')
      return { ...coord, conversationId }
    })
    const runId = await pas(info, app, 'Tura agentului pornește', 'Tura agentului rulează', async () => {
      let id = ''
      await expect.poll(async () => {
        for (const row of (await history(app, agent)).slice().reverse()) {
          if (RUNNING.has(String((await readRun(app, row.runId)).state?.status))) { id = row.runId; break }
        }
        return id
      }, { timeout: 180_000, intervals: [1000] }).not.toBe('')
      return id
    })
    await pas(info, app, 'Cât tura rulează, agentul e „în lucru” la fiecare verificare', 'Nicio verificare nu-l arată terminat cât tura e activă', async () => {
      const wrong: string[] = []
      let samples = 0
      for (;;) {
        // Starea turei întâi: dacă rulează încă după ce am citit cardul, cardul trebuia să fie „în lucru”.
        const card = (await tasks()).find(t => t.conversationId === agent.conversationId)?.state ?? 'lipsa'
        const status = String((await readRun(app, runId)).state?.status)
        if (!RUNNING.has(status)) break
        samples += 1
        if (card !== 'working' && card !== 'queued') wrong.push(`${new Date().toISOString()} card=${card} tura=${status}`)
        await app.page.waitForTimeout(700)
      }
      expect(samples, 'tura a rulat destul cât să fie verificată').toBeGreaterThan(5)
      expect(wrong, 'cardul a arătat altceva decât „în lucru” cât tura rula').toEqual([])
      return { verificari: samples }
    })
    await pas(info, app, 'Tura se încheie, iar cardul iese din „în lucru”', 'Cardul nu mai e „în lucru” după final', async () => {
      await finish(app, runId, 'claude-code').catch(() => undefined)
      await expect.poll(async () => (await tasks()).find(t => t.conversationId === agent.conversationId)?.state, { timeout: 60_000, intervals: [1000] }).not.toBe('working')
    })
  } finally { await app.stop() }
})
