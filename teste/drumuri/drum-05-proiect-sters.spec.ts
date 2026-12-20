import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { api, composerInput, enterGuest, finish, ids, openConversation, ownedPath, project, response, selectHarness, selectPermission, send } from '../lib/user-journeys.ts'
import { pas } from './pas.ts'

// Drumul 5 (retest 23 nov 2026, profilul lui Maintainer): ștergi proiectul la care
// aplicația ține minte că erai, repornești. Înainte: „Retry”, apoi fereastră
// neagră la fiecare pornire. Acum: aplicația se deschide, iar Coordonatorul
// unui proiect Git răspunde.
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

test('Proiectul la care erai e șters: repornești și aplicația se deschide, Coordonatorul răspunde (Claude)', async ({}, info) => {
  test.setTimeout(15 * 60_000)
  const app = await StachetaApp.launch()
  try {
    await pas(info, app, 'Pornești aplicația', 'Ecranul principal se deschide', () => enterGuest(app))
    const beta = await project(app, 'beta')
    const sters = await pas(info, app, 'Deschizi un proiect nou', 'Aplicația ține minte că ești în el', async () => {
      const rootDir = await ownedPath(app, path.resolve(app.profileRoot, 'live/projects', `sters-${Date.now().toString(36)}`))
      mkdirSync(rootDir, { recursive: true })
      await ownedPath(app, rootDir)
      const workspace = (await api(app, '/api/codevalanche/workspaces', 'POST', {
        name: 'Proiect de șters', rootDir, startRequestId: `csr_drum05_${Date.now().toString(36)}`,
        templateId: 'general_code_project', fidelityMode: 'close', primarySource: 'src_prompt', brief: '',
      })).workspace
      const route = `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}`
      const conversation = (await api(app, `${route}/conversations`, 'POST', { title: 'Conversația proiectului șters' })).conversation
      const w = { ...beta, key: 'sters', name: 'Proiect de șters', id: workspace.id as string, rootDir, conversationId: conversation.id as string }
      await openConversation(app, w)
      await expect.poll(async () => (await api(app, '/api/codevalanche-desktop/session-recovery?scope=selection')).plan?.session?.project?.workspaceId,
        { timeout: 60_000, intervals: [1000] }).toBe(w.id)
      return w
    })
    await pas(info, app, 'Proiectul e șters', 'Nu mai apare în listă', async () => {
      const route = `/api/codevalanche/workspaces/${encodeURIComponent(sters.id)}`
      let refusal: unknown = null
      try {
        await expect.poll(async () => { const answer = await response(app, route, 'DELETE'); refusal = answer.data; return answer.status },
          { timeout: 120_000, intervals: [2000] }).toBe(200)
      } catch (cause) {
        const runs = (await response(app, '/api/codevalanche-desktop/agent/runs')).data
        const short = ((runs as { runs?: Array<Record<string, unknown>> })?.runs ?? [])
          .map(run => `${run.status}:${run.workspaceId === sters.id ? 'ACEST' : run.workspaceId ? 'altul' : 'FARA'}`)
        const counts = short.reduce<Record<string, number>>((all, key) => ({ ...all, [key]: (all[key] ?? 0) + 1 }), {})
        const running = (await response(app, '/api/codevalanche-desktop/agent/running')).data
        const live = JSON.stringify(running).slice(0, 1500)
        throw new Error('Ștergerea a fost refuzată: ' + JSON.stringify(refusal) + ' ture: ' + JSON.stringify(counts) + ' în lucru: ' + live, { cause })
      }
      const listed = await api(app, '/api/codevalanche/workspaces')
      expect(listed.workspaces.some((row: { id: string }) => row.id === sters.id)).toBe(false)
      // Sesiunea salvată încă numește proiectul șters, exact ca pe PC-ul lui Maintainer.
      expect((await api(app, '/api/codevalanche-desktop/session-recovery?scope=selection')).plan?.session?.project?.workspaceId).toBe(sters.id)
    })
    await pas(info, app, 'Repornești aplicația', 'Se deschide (nu rămâne neagră), fără eroare', async () => {
      await app.restart()
      await expect(composerInput(app).or(app.page.getByTestId(ids.home))).toBeVisible({ timeout: 60_000 })
      expect(new URL(app.page.url()).searchParams.get('workspaceId')).not.toBe(sters.id)
      await app.page.waitForTimeout(3000)
      const alerts = await app.page.getByRole('alert').evaluateAll(nodes => nodes.map(node => (node as HTMLElement).innerText.trim()).filter(Boolean))
      expect(alerts, 'Fără erori pe ecran după pornire').toEqual([])
    })
    await pas(info, app, 'Creezi un proiect nou pe un folder Git și îi scrii Coordonatorului', 'Coordonatorul răspunde', async () => {
      const rootDir = await ownedPath(app, path.resolve(app.profileRoot, 'live/projects', `nou-${Date.now().toString(36)}`))
      mkdirSync(rootDir, { recursive: true })
      await ownedPath(app, rootDir)
      git(rootDir, 'init', '-q', '-b', 'main')
      git(rootDir, '-c', 'user.name=Proba', '-c', 'user.email=proba@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'start')
      const workspace = (await api(app, '/api/codevalanche/workspaces', 'POST', {
        name: 'Proiect nou dupa stergere', rootDir, startRequestId: `csr_drum05_nou_${Date.now().toString(36)}`,
        templateId: 'general_code_project', fidelityMode: 'close', primarySource: 'src_prompt', brief: '',
      })).workspace
      const wroute = '/api/codevalanche/workspaces/' + encodeURIComponent(workspace.id)
      const conversationId = (await api(app, wroute + '/conversations', 'POST', { coordinator: true })).conversation.id as string
      await api(app, wroute + '/projects', 'POST', { action: 'open_coordinator', conversationId })
      const w = { ...beta, key: 'nou', name: 'Proiect nou dupa stergere', id: workspace.id as string, rootDir, conversationId }
      await openConversation(app, w)
      await selectHarness(app, 'claude-code')
      await selectPermission(app, 'claude-code', 'full')
      await finish(app, await send(app, w, 'Reply exactly GATA. Do not use tools.'), 'claude-code')
      await expect(app.page.getByTestId(ids.assistantMessage).last()).toContainText('GATA', { timeout: 60_000 })
    })
    await pas(info, app, 'Repornești din nou', 'Se deschide iar, fără eroare', async () => {
      await app.restart()
      await expect(composerInput(app).or(app.page.getByTestId(ids.home))).toBeVisible({ timeout: 60_000 })
      await app.page.waitForTimeout(3000)
      expect(await app.page.getByRole('alert').evaluateAll(nodes => nodes.map(node => (node as HTMLElement).innerText.trim()).filter(Boolean))).toEqual([])
    })
  } finally { await app.stop() }
})
