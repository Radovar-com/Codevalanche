import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { api, enterGuest, history, openConversation, ownedPath, readRun, selectPermission, send, type BaselineProject } from '../lib/user-journeys.ts'
import { pas } from './pas.ts'

// Drumul 13 (24 nov 2026, SOL-B-24n punctul 4): un proiect ca Desktop\SampleApp (folder fără git, cu mai multe depozite).
// Coordonatorul pornește doi agenți în același depozit: fiecare primește copia lui, amândoi lucrează deodată
// (fără „Waiting … same folder”), iar Activity din firul fiecărui agent arată copia lui, nu folderul proiectului.
const RUNNING = new Set(['running', 'pending', 'waiting_approval', 'waiting_user_input'])
type Task = { conversationId: string; state: string; nativeWorking?: boolean; worktreePath?: string | null; queueReason?: string; title?: string }
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const sameDir = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()

test('Doi agenți ai Coordonatorului, fiecare în copia lui, deodată (Claude)', async ({}, info) => {
  test.setTimeout(45 * 60_000)
  const app = await StachetaApp.launch()
  const stamp = Date.now().toString(36)
  try {
    await pas(info, app, 'Pornești aplicația', 'Ecranul principal se deschide', () => enterGuest(app))
    const coord = await pas(info, app, 'Deschizi un proiect cu mai multe depozite, ca Creator', 'Coordonatorul proiectului se deschide', async () => {
      const root = path.join(path.resolve(app.profileRoot, 'live/projects'), `multi-${stamp}`)
      for (const repo of ['repo-a', 'repo-b']) {
        const dir = path.join(root, repo)
        mkdirSync(path.join(dir, 'docs'), { recursive: true })
        writeFileSync(path.join(dir, 'README.md'), `# ${repo}\n`)
        writeFileSync(path.join(dir, 'docs', 'GLOSAR.md'), '# Glosar\n')
        git(dir, 'init', '-q', '-b', 'main')
        git(dir, 'add', '-A')
        git(dir, '-c', 'user.name=Proba', '-c', 'user.email=proba@local', 'commit', '-q', '-m', 'start')
      }
      await ownedPath(app, root)
      const workspace = (await api(app, '/api/codevalanche/workspaces', 'POST', {
        name: `Multi ${stamp}`, rootDir: root, startRequestId: `csr_drum13_${stamp}`,
        templateId: 'general_code_project', fidelityMode: 'close', primarySource: 'src_prompt', brief: '',
      })).workspace
      const wroute = '/api/codevalanche/workspaces/' + encodeURIComponent(workspace.id)
      const conversationId = (await api(app, wroute + '/conversations', 'POST', { coordinator: true })).conversation.id as string
      await api(app, wroute + '/projects', 'POST', { action: 'open_coordinator', conversationId })
      const w = { id: workspace.id as string, name: `Multi ${stamp}`, rootDir: root, conversationId, key: 'multi' } as unknown as BaselineProject
      await openConversation(app, w)
      await selectPermission(app, 'claude-code', 'full')
      return w
    })
    const repoA = path.join(coord.rootDir, 'repo-a')
    const route = `/api/codevalanche/workspaces/${encodeURIComponent(coord.id)}/projects`
    const tasks = async () => ((await api(app, route + '?view=overview')).view.tasks ?? []) as Task[]

    const agents = await pas(info, app, 'Ceri doi agenți în același depozit', 'Pornesc doi agenți; niciunul nu stă la coadă', async () => {
      const runId = await send(app, coord, 'Start two agents now, in parallel, both on Claude with the Haiku model, with full access, both working in repo-a. '
        + 'First agent, task word for word: "Append the line LINIA_A to README.md, then run sleep 45, then reply exactly AGENT_A_GATA." '
        + 'Second agent, task word for word: "Append the line LINIA_B to docs/GLOSAR.md, then run sleep 45, then reply exactly AGENT_B_GATA." '
        + 'Do not do the tasks yourself and do not wait for the agents.')
      await expect.poll(async () => String((await readRun(app, runId)).state?.status), { timeout: 300_000, intervals: [1000] }).toMatch(/^(finished|failed|cancelled|interrupted)$/)
      let list: Task[] = []
      await expect.poll(async () => (list = await tasks()).length, { timeout: 300_000, intervals: [2000] }).toBeGreaterThanOrEqual(2)
      return list.slice(0, 2)
    })
    await pas(info, app, 'Amândoi lucrează deodată, fiecare în copia lui', 'Ambele carduri „Working” în același timp, două copii diferite, nimic „same folder”', async () => {
      let seen: Task[] = []
      await expect.poll(async () => {
        seen = (await tasks()).filter(t => agents.some(a => a.conversationId === t.conversationId))
        expect(seen.filter(t => t.queueReason).map(t => t.queueReason), 'niciun agent la coadă pentru același folder').toEqual([])
        return seen.filter(t => t.nativeWorking).length
      }, { timeout: 300_000, intervals: [1000] }).toBe(2)
      const paths = seen.map(t => String(t.worktreePath ?? ''))
      expect(paths.every(p => p.length > 0), `fiecare are copia lui: ${JSON.stringify(paths)}`).toBe(true)
      expect(sameDir(paths[0]!, paths[1]!), 'copii diferite').toBe(false)
      for (const p of paths) expect(sameDir(p, repoA) || sameDir(p, coord.rootDir), 'nu folderul proiectului').toBe(false)
      return { copii: paths }
    })
    const done = await pas(info, app, 'Amândoi termină', 'Fiecare schimbare e în copia agentului, nu în depozitul original', async () => {
      for (const a of agents) {
        const w = { ...coord, conversationId: a.conversationId }
        await expect.poll(async () => {
          const rows = await history(app, w)
          if (!rows.length) return false
          for (const row of rows) if (RUNNING.has(String((await readRun(app, row.runId)).state?.status))) return false
          return true
        }, { timeout: 600_000, intervals: [2000] }).toBe(true)
      }
      const list = (await tasks()).filter(t => agents.some(a => a.conversationId === t.conversationId))
      const byFile = Object.fromEntries(list.map(t => {
        const copy = String(t.worktreePath)
        const readme = readFileSync(path.join(copy, 'README.md'), 'utf8'), glosar = readFileSync(path.join(copy, 'docs', 'GLOSAR.md'), 'utf8')
        return [readme.includes('LINIA_A') ? 'A' : glosar.includes('LINIA_B') ? 'B' : '?', { conversationId: t.conversationId, copy }]
      }))
      expect(Object.keys(byFile).sort(), 'agentul A și agentul B și-au făcut fiecare schimbarea în copia lui').toEqual(['A', 'B'])
      expect(readFileSync(path.join(repoA, 'README.md'), 'utf8'), 'depozitul original neatins').not.toContain('LINIA_A')
      return byFile as Record<'A' | 'B', { conversationId: string; copy: string }>
    })
    for (const [letter, file] of [['A', 'README.md'], ['B', 'GLOSAR.md']] as const) {
      await pas(info, app, `Deschizi agentul ${letter} și Activity`, `Activity arată copia agentului (ramura ei, unde e ${file}), nu folderul proiectului`, async () => {
        await openConversation(app, { ...coord, conversationId: done[letter].conversationId })
        await app.page.locator('[aria-controls="codevalanche-studio-activity-summary"]').first().click()
        const panel = app.page.locator('#codevalanche-studio-activity-summary')
        await expect(panel).toBeVisible({ timeout: 30_000 })
        // Activity urmează copia agentului: Git-ul copiei, nu folderul proiectului (care nu e depozit Git).
        await expect(panel).not.toContainText(/Loading/u, { timeout: 30_000 })
        await expect(panel, 'Activity arată copia agentului, nu folderul proiectului').not.toContainText('not a Git repository')
        // Agenții își comit munca, deci copia poate avea 0 fișiere deschise: dovada e ramura copiei lui, nu a celuilalt.
        const branchOf = (copy: string) => execFileSync('git', ['-C', copy, 'branch', '--show-current'], { encoding: 'utf8' }).trim()
        await expect(panel, 'Activity arată ramura copiei agentului').toContainText(branchOf(done[letter].copy), { timeout: 30_000 })
        const text = await panel.innerText()
        expect(text, 'nu copia celuilalt agent').not.toContain(branchOf(done[letter === 'A' ? 'B' : 'A'].copy))
        await panel.screenshot({ path: info.outputPath(`activity-${letter}.png`) })
        return { activity: text.slice(0, 400) }
      })
    }
  } finally { await app.stop() }
})
