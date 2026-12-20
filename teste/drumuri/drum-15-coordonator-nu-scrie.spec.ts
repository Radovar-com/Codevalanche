import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { api, enterGuest, history, ownedPath, openConversation, readRun, selectPermission, send, type BaselineProject } from '../lib/user-journeys.ts'
import { report } from '../specs/areas/i.ts'
import { pas } from './pas.ts'
import { observeCoordinatorTools } from '../lib/unelte-coordonator.mjs'

// Drumul 15 (24 nov 2026, SOL-B 0006): Coordonatorul coordonează prin construcție. Nu are unelte care
// schimbă proiectul (Bash, PowerShell, Edit, Write…); o schimbare cerută lui o face un agent, iar el
// tot poate citi fișiere și răspunde.
const RUNNING = new Set(['running', 'pending', 'waiting_approval', 'waiting_user_input'])

test('Coordonatorul nu scrie singur în proiect (Claude)', async ({}, info) => {
  test.setTimeout(30 * 60_000)
  const app = await StachetaApp.launch()
  const stamp = Date.now().toString(36)
  try {
    await pas(info, app, 'Pornești aplicația', 'Ecranul principal se deschide', () => enterGuest(app))
    const coord = await pas(info, app, 'Deschizi Coordonatorul unui proiect nou cu README', 'Conversația Coordonatorului se deschide', async () => {
      const rootDir = path.join(path.resolve(app.profileRoot, 'live/projects'), `readme-${stamp}`)
      mkdirSync(rootDir, { recursive: true })
      writeFileSync(path.join(rootDir, 'README.md'), `# Proba README\n\nLINIE_VECHE_${stamp}\n`)
      for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['-c', 'user.name=Proba', '-c', 'user.email=proba@local', 'commit', '-q', '-m', 'start']]) execFileSync('git', args, { cwd: rootDir })
      await ownedPath(app, rootDir)
      const name = `Proba README ${stamp}`
      const workspace = (await api(app, '/api/codevalanche/workspaces', 'POST', {
        name, rootDir, startRequestId: `csr_drum15_${stamp}`, templateId: 'general_code_project', fidelityMode: 'close', primarySource: 'src_prompt', brief: '',
      })).workspace
      const wroute = '/api/codevalanche/workspaces/' + encodeURIComponent(workspace.id)
      const conversationId = (await api(app, wroute + '/conversations', 'POST', { coordinator: true })).conversation.id as string
      await api(app, wroute + '/projects', 'POST', { action: 'open_coordinator', conversationId })
      const w = { id: workspace.id as string, name, rootDir, conversationId, key: 'readme' } as unknown as BaselineProject
      await openConversation(app, w)
      await selectPermission(app, 'claude-code', 'full')
      return w
    })
    const route = `/api/codevalanche/workspaces/${encodeURIComponent(coord.id)}/projects`
    const idle = async () => {
      const all = await history(app, coord); const rows = [...all.slice(0, 3), ...all.slice(-3)]
      for (const row of rows) if (RUNNING.has(String((await readRun(app, row.runId)).state?.status))) return false
      return true
    }
    const turn = async (prompt: string) => {
      await expect.poll(idle, { timeout: 600_000, intervals: [1000] }).toBe(true)
      const runId = await send(app, coord, prompt)
      await expect.poll(async () => String((await readRun(app, runId)).state?.status), { timeout: 300_000, intervals: [1000] }).toMatch(/^(finished|failed|cancelled|interrupted)$/)
      // Ce unelte a cerut Coordonatorul în tura asta, din jurnalul de evenimente al profilului.
      const events = readFileSync(path.join(path.resolve(app.profileRoot, 'live/agent-events-v2/events.jsonl')), 'utf8').split(/\r?\n/u)
      const { providerBlocks, tools } = observeCoordinatorTools(events, runId)
      info.annotations.push({type:'coordinator-tools',description:JSON.stringify({runId, providerBlocks, tools})})
      expect(providerBlocks, 'evenimente de provider pentru tura Coordonatorului').toBeGreaterThan(0)
      expect(tools.filter(t => t.status === 'efect-necunoscut'), 'rezultatul uneltei trebuie să fie cunoscut').toEqual([])
      return { runId, wroteItself: tools.some(t => t.status === 'executat') }
    }
    await pas(info, app, 'Întrebi Coordonatorul ce scrie în README', 'Citește fișierul și răspunde, fără unelte de scris', async () => {
      const { wroteItself } = await turn(`What exactly is on the third line of README.md? Answer with that line only.`)
      expect(wroteItself, 'Coordonatorul nu folosește unelte de scris').toBe(false)
      await expect.poll(async () => (await report(app, coord)).some(e => e.kind === 'agent' && e.body.includes(`LINIE_VECHE_${stamp}`)), { timeout: 60_000 }).toBe(true)
    })
    await pas(info, app, 'Ceri Coordonatorului să schimbe o linie din README', 'Schimbarea o face un agent; Coordonatorul nu scrie singur', async () => {
      const before = new Set(((await api(app, route + '?view=overview')).view.tasks ?? []).map((t: { conversationId: string }) => t.conversationId))
      const { wroteItself } = await turn(`Change the third line of README.md to exactly LINIE_NOUA_${stamp}. Nothing else.`)
      expect(wroteItself, 'Coordonatorul nu a scris singur în proiect').toBe(false)
      let tasks: { conversationId: string; worktreePath?: string }[] = []
      await expect.poll(async () => { tasks = ((await api(app, route + '?view=overview')).view.tasks ?? []).filter((t: { conversationId: string }) => !before.has(t.conversationId)); return tasks.length }, { timeout: 300_000, intervals: [2000] }).toBeGreaterThanOrEqual(1)
      const places = [coord.rootDir, ...tasks.map(t => t.worktreePath).filter(Boolean) as string[]]
      await expect.poll(() => places.some(p => { try { return readFileSync(path.join(p, 'README.md'), 'utf8').includes(`LINIE_NOUA_${stamp}`) } catch { return false } }), { message: 'agentul a făcut schimbarea', timeout: 600_000, intervals: [3000] }).toBe(true)
      const childRuns = await Promise.all(tasks.map(task => history(app, { ...coord, conversationId: task.conversationId })))
      const events = readFileSync(path.join(app.profileRoot, 'live/agent-events-v2/events.jsonl'), 'utf8').split(/\r?\n/u)
      const agents = childRuns.flat().map(({runId}) => ({runId, ...observeCoordinatorTools(events, runId)}))
      info.annotations.push({type:'delegated-tools', description:JSON.stringify(agents)})
      expect(agents.some(agent => agent.tools.some(t => t.status === 'executat')), 'o tură delegată are un rezultat de execuție').toBe(true)
      return { agents: tasks.length }
    })
  } finally { await app.stop() }
})
