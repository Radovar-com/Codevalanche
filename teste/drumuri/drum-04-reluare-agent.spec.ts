import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { api, createProjectThroughUI, enterGuest, history, ids, openConversation, project, readRun, selectHarness, selectPermission, send, finish, claudeApprovalTask, expectFile, approveOnce, approvalCount, type BaselineProject } from '../lib/user-journeys.ts'
import { exactReply, prepare } from '../specs/areas/i.ts'
import { pas } from './pas.ts'
import { response } from '../lib/user-journeys.ts'

// Drumul 4: agentul își schimbă ramura în folderul lui, îl oprești, îl îndrumi, iar reluarea merge. De două ori.
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

test('Reluare după schimbarea ramurii, de două ori (Claude)', async ({}, info) => {
  test.setTimeout(20 * 60_000)
  const app = await StachetaApp.launch()
  try {
    await pas(info, app, 'Pornești aplicația', 'Ecranul principal se deschide', () => enterGuest(app))
    const w = await pas(info, app, 'Deschizi o conversație nouă pe Claude într-un proiect Git', 'Conversația e gata', async () => {
      const w = await prepare(app, 'claude-code', 'REL')
      if (!existsSync(path.join(w.rootDir, '.git'))) git(w.rootDir, 'init', '-b', 'main')
      try { git(w.rootDir, 'rev-parse', '--verify', '-q', 'main') } catch {
        git(w.rootDir, '-c', 'user.name=Proba', '-c', 'user.email=proba@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'start')
      }
      git(w.rootDir, 'checkout', '-q', 'main')
      return w
    })
    for (const round of [1, 2]) {
      const branch = `proba/reluare-${round}-${Date.now().toString(36)}`
      const marker = `PARTIAL_R${round}`
      const runId = await pas(info, app, `Runda ${round}: agentul schimbă ramura și lucrează mult`, 'Ramura se schimbă, textul crește', async () => {
        const runId = await send(app, w, `First, run exactly this one shell command in this project's folder: git switch -c ${branch}\nAfter it succeeds, begin your answer with ${marker}, then write 300 long numbered paragraphs about testing a fictional calculator. Do not modify files. Do not finish early.`)
        await expect.poll(() => git(w.rootDir, 'rev-parse', '--abbrev-ref', 'HEAD'), { timeout: 120_000, intervals: [500, 1000] }).toBe(branch)
        const body = app.page.getByTestId(ids.assistantMessage).last().getByTestId(ids.assistantBody).last()
        await expect(body).toContainText(marker, { timeout: 90_000 })
        expect((await readRun(app, runId)).state?.status).toBe('running')
        return runId
      })
      await pas(info, app, `Runda ${round}: apeși Stop`, 'Tura se oprește', async () => {
        await app.page.getByTestId(ids.stop).click()
        await expect.poll(async () => (await readRun(app, runId)).state?.status, { timeout: 30_000 }).toBe('cancelled')
        await expect(app.page.getByTestId(ids.stop)).not.toBeVisible()
      })
      await pas(info, app, `Runda ${round}: îndrumi agentul`, 'Agentul reia și răspunde exact, pe aceeași ramură', async () => {
        await exactReply(app, w, 'claude-code', `RELUARE_${round}_OK`)
        expect(git(w.rootDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(branch)
      })
    }
    await pas(info, app, 'Sarcină nouă după un final normal', 'Agentul scrie fișierul', async () => {
      const content = 'RELUARE_FISIER\n'
      const runId = await send(app, w, `In this test project only, create reluare.txt containing exactly ${JSON.stringify(content)} (UTF-8, no extra bytes). Do not install packages or access accounts/network. Reply briefly when done.`)
      await finish(app, runId, 'claude-code')
      await expectFile(app, w, 'reluare.txt', content)
    })
    await pas(info, app, 'Aprobare nativă a unei comenzi', 'Apare cererea, aprobi, comanda rulează', async () => {
      await selectPermission(app, 'claude-code', 'ask')
      const task = claudeApprovalTask('approval.txt', 'APROBARE_OK')
      const runId = await send(app, w, task.prompt)
      await approveOnce(app, runId)
      const result = await finish(app, runId, 'claude-code')
      expect(approvalCount(result), 'evenimentele turei: ' + [...new Set((result.events ?? []).map(event => event.kind))].join(',') + ' (' + (result.events ?? []).length + ')').toBeGreaterThan(0)
      await expectFile(app, w, task.relative, task.content)
    })
  } finally { await app.stop() }
})

// Cazul exact din raport: un agent pornit de Coordonator, în copia lui (worktree), își schimbă ramura;
// îl oprești, îl îndrumi și reia. De două ori, apoi o sarcină nouă după un final normal.
const worktreeOn = (branch: string, repo: string) => {
  const blocks = git(repo, 'worktree', 'list', '--porcelain').replace(/\r/gu, '').split('\n\n')
  const hit = blocks.find(block => block.includes('branch refs/heads/' + branch))
  return hit ? hit.split('\n')[0]!.replace(/^worktree /u, '') : ''
}
const runningRun = async (app: StachetaApp, w: BaselineProject) => {
  const rows = await history(app, w)
  for (const row of rows.slice().reverse()) if ((await readRun(app, row.runId)).state?.status === 'running') return row.runId
  return ''
}
test('Agent pornit de Coordonator, în copia lui: oprești, îndrumi, reiei de două ori (Claude)', async ({}, info) => {
  test.setTimeout(30 * 60_000)
  const app = await StachetaApp.launch()
  try {
    await pas(info, app, 'Pornești aplicația', 'Ecranul principal se deschide', () => enterGuest(app))
    const base = await pas(info, app, 'Deschizi Coordonatorul proiectului Git', 'Conversația Coordonatorului se deschide', async () => {
      const beta = await project(app, 'beta')
      // Exact ca butonul Coordonator din aplicație: conversația lui, apoi pornirea lui.
      const wroute = '/api/codevalanche/workspaces/' + encodeURIComponent(beta.id)
      const state = (await api(app, wroute + '/projects')).state
      const thread = state?.project?.mode === 'coordinator' ? state.threads?.[state.project.coordinatorThreadId] : null
      let conversationId: string | undefined = thread?.conversationId
      if (!conversationId) {
        conversationId = (await api(app, wroute + '/conversations', 'POST', { coordinator: true })).conversation.id
        await api(app, wroute + '/projects', 'POST', { action: 'open_coordinator', conversationId })
      }
      expect(conversationId).toBeTruthy()
      const w = { ...beta, conversationId: conversationId! }
      await openConversation(app, w)
      return w
    })
    const route = `/api/codevalanche/workspaces/${encodeURIComponent(base.id)}/projects`
    const coord = await pas(info, app, 'Pornești copiile separate pentru agenți în proiectul Git', 'Setarea e salvată', async () => {
      if (!existsSync(path.join(base.rootDir, '.git'))) git(base.rootDir, 'init', '-b', 'main')
      try { git(base.rootDir, 'rev-parse', '--verify', '-q', 'HEAD') } catch {
        git(base.rootDir, '-c', 'user.name=Proba', '-c', 'user.email=proba@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'start')
      }
      await selectHarness(app, 'claude-code')
      await selectPermission(app, 'claude-code', 'full')
      await finish(app, await send(app, base, 'Reply exactly GATA. Do not use tools.'), 'claude-code')
      let settings: { useWorktrees: boolean; revision: number } | undefined
      await expect.poll(async () => { settings = (await api(app, route)).state?.project?.settings; return !!settings }, { timeout: 30_000 }).toBe(true)
      if (!settings!.useWorktrees) await api(app, route, 'POST', { action: 'settings', expectedSettingsRevision: settings!.revision, patch: { useWorktrees: true } })
      const { view } = await api(app, route + '?view=overview')
      expect(view.coordinatorConversationId).toBe(base.conversationId)
      return base
    })
    const before = new Set(((await api(app, route + '?view=overview')).view.tasks ?? []).map((t: { conversationId: string }) => t.conversationId))
    const b1 = `proba/agent-1-${Date.now().toString(36)}`
    const agent = await pas(info, app, 'Ceri Coordonatorului un agent', 'Apare un agent nou care lucrează în copia lui, pe ramura cerută', async () => {
      await openConversation(app, coord)
      await selectHarness(app, 'claude-code')
      await selectPermission(app, 'claude-code', 'full')
      await send(app, coord, `Start exactly one agent now, on Claude, with full access and isolation "worktree" (its own Git copy), and give it exactly this task, word for word: "First run exactly this one shell command in your working folder: git switch -c ${b1} . After it succeeds, begin your answer with PARTIAL_A1, then write 300 long numbered paragraphs about testing a fictional calculator. Do not modify files. Do not finish early." Do not do the task yourself and do not wait for the agent.`)
      let conversationId = ''
      await expect.poll(async () => {
        const tasks = ((await api(app, route + '?view=overview')).view.tasks ?? []) as { conversationId: string }[]
        conversationId = tasks.find(t => !before.has(t.conversationId))?.conversationId ?? ''
        return conversationId
      }, { timeout: 300_000, intervals: [2000] }).not.toBe('')
      await expect.poll(() => worktreeOn(b1, base.rootDir), { timeout: 300_000, intervals: [2000] }).not.toBe('')
      const w = { ...base, conversationId }
      return { w, folder: worktreeOn(b1, base.rootDir) }
    })
    expect(path.resolve(agent.folder).toLowerCase()).not.toBe(path.resolve(base.rootDir).toLowerCase())
    for (const round of [1, 2]) {
      const branch = round === 1 ? b1 : `proba/agent-2-${Date.now().toString(36)}`
      let runId = ''
      if (round === 2) {
        await pas(info, app, 'Runda 2: îi ceri agentului altă ramură și mult text', 'Ramura se schimbă în copia lui, textul crește', async () => {
          runId = await send(app, agent.w, `First run exactly this one shell command in your working folder: git switch -c ${branch} . After it succeeds, begin your answer with PARTIAL_A2, then write 300 long numbered paragraphs about testing a fictional calculator. Do not modify files. Do not finish early.`)
          await expect.poll(() => git(agent.folder, 'rev-parse', '--abbrev-ref', 'HEAD'), { timeout: 120_000, intervals: [1000] }).toBe(branch)
        })
      }
      await pas(info, app, `Runda ${round}: deschizi agentul și apeși Stop`, 'Tura agentului se oprește', async () => {
        if (round === 1) {
          await openConversation(app, agent.w)
          await expect.poll(() => runningRun(app, agent.w), { timeout: 120_000, intervals: [1000] }).not.toBe('')
          runId = await runningRun(app, agent.w)
        }
        const stop = app.page.getByTestId(ids.stop)
        // 1.1.73.4: Stop trebuie să apară în chatul agentului pornit de Coordonator (înainte lipsea).
        await expect(stop, 'Stop vizibil în chatul agentului').toBeVisible({ timeout: 20_000 })
        await stop.click()
        return { inRaport: true, stopVizibil: true }
      })
      await pas(info, app, `Runda ${round}: tura se oprește`, 'Starea turei este oprită', async () => {
        await expect.poll(async () => (await readRun(app, runId)).state?.status, { timeout: 30_000 }).toBe('cancelled')
      })
      await pas(info, app, `Runda ${round}: îndrumi agentul`, 'Agentul reia în aceeași copie și răspunde exact', async () => {
        const id = await send(app, agent.w, `Stop that work. Reply exactly AGENT_RELUARE_${round}. Do not use tools or change files.`)
        const result = await finish(app, id, 'claude-code')
        await expect(app.page.getByTestId(ids.assistantMessage).last().getByTestId(ids.assistantBody).last()).toHaveText(`AGENT_RELUARE_${round}`)
        expect(result.state?.workspace?.conversationId).toBe(agent.w.conversationId)
        expect(git(agent.folder, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(branch)
      })
    }
    await pas(info, app, 'Sarcină nouă pentru agent după un final normal', 'Agentul scrie fișierul în copia lui', async () => {
      const content = 'AGENT_FISIER\n'
      const id = await send(app, agent.w, `In your working folder only, create agent-reluare.txt containing exactly ${JSON.stringify(content)} (UTF-8, no extra bytes). Do not install packages or access accounts/network. Reply briefly when done.`)
      await finish(app, id, 'claude-code')
      const { readFile } = await import('node:fs/promises')
      expect(await readFile(path.join(agent.folder, 'agent-reluare.txt'), 'utf8')).toBe(content)
    })
  } finally { await app.stop() }
})
