import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { api, composerInput, enterGuest, freshConversation, history, ownedPath, ids, openConversation, readRun, selectHarness, selectPermission, send, type BaselineProject } from '../lib/user-journeys.ts'
import { report } from '../specs/areas/i.ts'
import { optiuneIntrebare } from '../lib/adevar.ts'
import { pas } from './pas.ts'

// Drumul 12 (24 nov 2026): proba în aplicația reală a reparațiilor SOL-24n care aveau doar teste de cod.
// 0004 primul mesaj nu ajunge în Instrucțiuni; 0002 întrebarea agentului rămâne după închidere și răspunsul îl continuă;
// 0006 corectura Coordonatorului apare „From Coordinator”; 0005 cardul se oprește imediat la Stop;
// 0001 un mesaj trimis cât Coordinatorul are tura lui pleacă singur, fără „Paused”, și căsuța e goală după repornire.
const RUNNING = new Set(['running', 'pending', 'waiting_approval', 'waiting_user_input'])
type Task = { conversationId: string; state: string }

test('Reparațiile lui Sol, văzute în aplicație (Claude)', async ({}, info) => {
  test.setTimeout(60 * 60_000)
  const app = await StachetaApp.launch()
  const stamp = Date.now().toString(36)
  try {
    await pas(info, app, 'Pornești aplicația', 'Ecranul principal se deschide', () => enterGuest(app))
    const coord = await pas(info, app, 'Deschizi Coordonatorul proiectului', 'Conversația Coordonatorului se deschide', async () => {
      // Proiect nou la fiecare rulare: un Coordonator fără mesaje rămase din versiunile vechi (coada lor pe pauză ar ține tot).
      const rootDir = path.join(path.resolve(app.profileRoot, 'live/projects'), `sol-${stamp}`)
      mkdirSync(rootDir, { recursive: true })
      writeFileSync(path.join(rootDir, 'README.md'), '# Proba Sol\n')
      for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['-c', 'user.name=Proba', '-c', 'user.email=proba@local', 'commit', '-q', '-m', 'start']]) execFileSync('git', args, { cwd: rootDir })
      await ownedPath(app, rootDir)
      const name = `Proba Sol ${stamp}`
      const workspace = (await api(app, '/api/codevalanche/workspaces', 'POST', {
        name, rootDir, startRequestId: `csr_drum12_${stamp}`, templateId: 'general_code_project', fidelityMode: 'close', primarySource: 'src_prompt', brief: '',
      })).workspace
      const wroute = '/api/codevalanche/workspaces/' + encodeURIComponent(workspace.id)
      const conversationId = (await api(app, wroute + '/conversations', 'POST', { coordinator: true })).conversation.id as string
      await api(app, wroute + '/projects', 'POST', { action: 'open_coordinator', conversationId })
      // Agenții lucrează în folderul proiectului (se vede pe disc cât au făcut); copiile proprii le verifică drumul 13.
      const settings = (await api(app, wroute + '/projects')).state?.project?.settings
      if (settings?.useWorktrees) await api(app, wroute + '/projects', 'POST', { action: 'settings', expectedSettingsRevision: settings.revision, patch: { useWorktrees: false } })
      const w = { id: workspace.id as string, name, rootDir, conversationId, key: 'sol' } as unknown as BaselineProject
      await openConversation(app, w)
      await selectPermission(app, 'claude-code', 'full')
      return w
    })
    const route = `/api/codevalanche/workspaces/${encodeURIComponent(coord.id)}/projects`
    const tasks = async () => ((await api(app, route + '?view=overview')).view.tasks ?? []) as Task[]
    const coordReport = async () => {
      const r = (await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(coord.id)}/conversations/${encodeURIComponent(coord.conversationId)}/report`)).report
      return { total: Number(r.entryTotal ?? r.entries.length), entries: r.entries as { kind: string; body: string }[] }
    }
    const idle = async (w: BaselineProject) => {
      const all = await history(app, w); const rows = [...all.slice(0, 3), ...all.slice(-3)]
      for (const row of rows) if (RUNNING.has(String((await readRun(app, row.runId)).state?.status))) return false
      return true
    }
    const ask = async (prompt: string) => {
      await openConversation(app, coord)
      await expect.poll(() => idle(coord), { timeout: 600_000, intervals: [2000] }).toBe(true)
      const runId = await send(app, coord, prompt)
      let status = ''
      await expect.poll(async () => (status = String((await readRun(app, runId)).state?.status)), { timeout: 300_000, intervals: [1000] }).toMatch(/^(finished|failed|cancelled|interrupted)$/)
      expect(status, 'Tura Coordonatorului se încheie cu succes').toBe('finished')
    }
    const newAgent = async (before: Set<string>) => {
      let fresh: Task[] = []
      await expect.poll(async () => { fresh = (await tasks()).filter(t => !before.has(t.conversationId)); return fresh.length }, { timeout: 300_000, intervals: [2000] }).toBeGreaterThanOrEqual(1)
      return { ...coord, conversationId: fresh[0]!.conversationId }
    }

    // 0004: primul mesaj (ținta Coordonatorului) nu devine Instrucțiuni când deschizi setările proiectului.
    await pas(info, app, '(0004) Deschizi setările proiectului', 'Instrucțiunile rămân fără primul mesaj; ținta Coordonatorului rămâne a lui', async () => {
      const goal = `Uită-te prin proiect și spune-mi în 5 rânduri ce e. ${stamp}`
      const settings = (await api(app, route)).state?.project?.settings
      await api(app, route, 'POST', { action: 'settings', expectedSettingsRevision: settings.revision, patch: { goal } })
      await openConversation(app, coord)
      const menu = app.page.getByRole('button', { name: `Project options for ${coord.name}`, exact: true }).first()
      await expect(menu).toBeAttached({ timeout: 30_000 })
      await menu.click({ force: true })
      await app.page.getByTestId('project-menu-settings').click()
      await expect(app.page.getByTestId('project-settings-window')).toBeVisible({ timeout: 30_000 })
      await app.page.waitForTimeout(5000)
      const memory = (await api(app, `${route}?view=memory&conversationId=${encodeURIComponent(coord.conversationId)}`)).view
      expect(String(memory?.instructions?.text ?? ''), 'Instrucțiunile nu primesc primul mesaj').not.toContain(stamp)
      expect((await api(app, route)).state?.project?.settings?.goal, 'ținta rămâne la Coordonator').toBe(goal)
      await app.page.getByTestId('project-settings-close').click()
      return { instructiuni: String(memory?.instructions?.text ?? '').slice(0, 80) }
    })

    // 0002: o întrebare deschisă a agentului rămâne după închiderea aplicației; răspunsul îl continuă.
    const asker = await pas(info, app, '(0002) Un agent îți pune o întrebare', 'Agentul așteaptă răspunsul tău', async () => {
      const w = await freshConversation(app, 'claude-code', `D12-${stamp}`)
      await openConversation(app, w)
      await selectHarness(app, 'claude-code')
      await selectPermission(app, 'claude-code', 'full')
      const runId = await send(app, w, 'Use the AskUserQuestion tool to ask me exactly one question, "Ce culoare?", with exactly two options: ROSU and ALBASTRU. After I answer, reply exactly CULOARE_ followed by my answer (for example CULOARE_ROSU). Do nothing else.')
      await expect.poll(async () => (await readRun(app, runId)).state?.status, { timeout: 180_000, intervals: [1000] }).toBe('waiting_user_input')
      return { ...w, runId }
    })
    await pas(info, app, '(0002) Închizi și redeschizi aplicația cât întrebarea e deschisă', 'Tura e „întreruptă”, nu „eșuată”, și întrebarea e încă acolo', async () => {
      await app.restart(); await enterGuest(app)
      const afterRestart = String((await readRun(app, asker.runId)).state?.status)
      expect(afterRestart, 'după repornire, nu „failed”').not.toBe('failed')
      expect(afterRestart, 'tura așteaptă tot răspunsul (sau e întreruptă cu întrebarea păstrată)').toMatch(/^(waiting_user_input|interrupted)$/)
      const state = (await readRun(app, asker.runId)).state
      expect(state?.pendingUserQuestion?.status, 'întrebarea rămâne deschisă').toBe('waiting')
      info.annotations.push({ type: '0002', description: JSON.stringify({ afterRestart }) })
      await openConversation(app, asker)
      await expect(optiuneIntrebare(app.page, 'ROSU').filter({ visible: true }).first()).toBeVisible({ timeout: 60_000 })
      return { stare: state?.status }
    })
    await pas(info, app, '(0002) Răspunzi la întrebare', 'Agentul continuă și folosește răspunsul', async () => {
      const option = optiuneIntrebare(app.page, 'ROSU').filter({ visible: true }).first()
      await expect(option).toBeVisible({ timeout: 60_000 })
      await option.click()
      const go = app.page.getByTestId('provider-question-continue')
      await expect(go, 'Continue apare după alegere').toBeVisible({ timeout: 15_000 })
      await go.click()
      await expect.poll(async () => (await report(app, asker)).some(e => e.kind === 'agent' && e.body.includes('CULOARE_ROSU')), { message: 'răspunsul după repornire continuă agentul', timeout: 300_000, intervals: [2000] }).toBe(true)
      await expect.poll(() => idle(asker), { timeout: 120_000, intervals: [2000] }).toBe(true)
    })

    // 0006 + 0005: un agent lung; Coordonatorul îi trimite o corectură; apoi Stop din firul agentului.
    const stepsDir = path.join(coord.rootDir, `sol-${stamp}`)
    const stepsMade = () => existsSync(stepsDir) ? readdirSync(stepsDir).filter(f => /^pas-\d+\.txt$/u.test(f)).length : 0
    let before = new Set((await tasks()).map(t => t.conversationId))
    const long = await pas(info, app, '(0006) Ceri Coordonatorului un agent cu o sarcină lungă', 'Agentul pornește și lucrează pas cu pas', async () => {
      await ask(`Start exactly one agent now, on Claude with the Haiku model, with full access, in the project folder. Give it exactly this task, word for word: "Create the folder ${path.basename(stepsDir)} in your working folder. Then do 80 steps, one at a time, each as its own separate shell command, never batched: for N from 1 to 80, run sleep 6 and then create the file ${path.basename(stepsDir)}/pas-N.txt containing N. After the last step reply exactly PASI_GATA." Do not do the task yourself and do not wait for the agent.`)
      const w = await newAgent(before)
      await expect.poll(stepsMade, { timeout: 240_000, intervals: [1000] }).toBeGreaterThanOrEqual(2)
      return w
    })
    const correction = `CORECTURA_${stamp.toUpperCase()}`
    await pas(info, app, '(0006) Ceri Coordonatorului să-i trimită o corectură cât lucrează', 'În firul agentului corectura apare „From Coordinator”', async () => {
      await ask(`The agent you just started is still working. Send it this correction now, while it works, word for word: "${correction}: keep going exactly as before." Do not stop it and do not start another agent.`)
      await openConversation(app, long)
      try {
        await expect(app.page.getByTestId('from-coordinator-box').filter({ hasText: correction }).first()).toBeVisible({ timeout: 300_000 })
      } catch (error) {
        // Which row drew the correction instead, and with what id (drum-sol-b on 1.1.74.12).
        const rows = await app.page.evaluate((text) => [...document.querySelectorAll('[id]')]
          .filter(el => el.textContent?.includes(text) && el.children.length && el.textContent.length < 600)
          .map(el => `${el.tagName}#${el.id}[${el.getAttribute('data-testid') ?? ''}]`).slice(-6), correction)
        info.annotations.push({ type: 'diagnostic', description: `rows with the correction: ${rows.join(' | ')}` })
        throw error
      }
      const asAgent = (await report(app, long)).filter(e => e.kind === 'agent' && e.body.trim().startsWith(correction))
      expect(asAgent.length, 'corectura nu apare ca text al agentului').toBe(0)
    })
    await pas(info, app, '(0005) Apeși Stop în firul agentului', 'Cardul din stânga trece pe „oprit” în aceeași secundă', async () => {
      await openConversation(app, long)
      const status = app.page.locator(`[data-codevalanche-sidebar-row="${long.conversationId}"] [data-testid="sidebar-card-status"]`).first()
      await expect(status, 'cât lucrează, cardul e „working”').toHaveAttribute('data-status', 'working', { timeout: 60_000 })
      const stop = app.page.getByTestId(ids.stop)
      await expect(stop).toBeVisible({ timeout: 30_000 })
      await stop.click()
      const clicked = Date.now()
      await expect(status).not.toHaveAttribute('data-status', 'working', { timeout: 3000 })
      return { secunde: (Date.now() - clicked) / 1000, card: await status.getAttribute('data-status') }
    })

    // 0001: un mesaj trimis cât Coordonatorul are o tură pornită de el (raportul unui agent) pleacă singur.
    before = new Set((await tasks()).map(t => t.conversationId))
    const marker = `MESAJ_COADA_${stamp.toUpperCase()}`
    await pas(info, app, '(0001) Trimiți un mesaj cât Coordonatorul își face tura lui', 'Mesajul pleacă singur după tura lui, fără „Paused”', async () => {
      await ask('Start exactly one agent now, on Claude with the Haiku model, with full access, in the project folder. Give it exactly this task, word for word: "Run sleep 15, then reply exactly AGENT_SCURT_GATA." Do not do the task yourself and do not wait for the agent. When it reports back, tell me its final line.')
      await newAgent(before)
      const known = new Set((await history(app, coord)).map(r => r.runId))
      let busy = ''
      await expect.poll(async () => {
        for (const row of (await history(app, coord)).filter(r => !known.has(r.runId))) if ((await readRun(app, row.runId)).state?.status === 'running') { busy = row.runId; break }
        return busy
      }, { timeout: 600_000, intervals: [250] }).not.toBe('')
      await composerInput(app).fill(`Reply exactly ${marker}. Do not start agents.`)
      await app.page.getByTestId(ids.send).click()
      await expect.poll(async () => (await coordReport()).entries.some(e => e.kind === 'agent' && e.body.includes(marker)), { timeout: 600_000, intervals: [2000] }).toBe(true)
      const q = (await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(coord.id)}/prompt-queue?conversationId=${encodeURIComponent(coord.conversationId)}`)).snapshot
      expect(q.dispatchPaused ?? false, 'coada nu e pe pauză').toBe(false)
      expect(q.rows.length, 'nimic rămas la coadă').toBe(0)
      await expect(app.page.getByTestId('studio-queued-follow-up-retry')).toHaveCount(0)
      return { turaLui: busy }
    })
    await pas(info, app, '(0001) Închizi și redeschizi', 'Căsuța de scris e goală; mesajul a plecat o singură dată', async () => {
      await expect.poll(() => idle(coord), { timeout: 600_000, intervals: [2000] }).toBe(true)
      await app.restart(); await enterGuest(app)
      await openConversation(app, coord)
      await app.page.waitForTimeout(3000)
      await expect(composerInput(app)).toHaveValue('')
      const mine = (await coordReport()).entries.filter(e => e.kind !== 'agent' && e.body.includes(marker))
      expect(mine.length, 'mesajul trimis o dată').toBe(1)
      await expect(app.page.getByTestId('studio-queued-follow-up-row')).toHaveCount(0)
    })
  } finally { await app.stop() }
})
