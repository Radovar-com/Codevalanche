import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { api, enterGuest, openConversation, ownedPath, project } from '../lib/user-journeys.ts'
import { pas } from './pas.ts'

// Creates draft pull requests only in an explicitly selected test repository.
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

test('Commit și PR din Activity, de trei ori la rând, pe depozitul de probă (Claude)', async ({}, info) => {
  const target = process.env.CODEVALANCHE_TEST_PR_REPOSITORY ?? ''
  if (process.env.CODEVALANCHE_TEST_ALLOW_DRAFT_PRS !== '1' || !/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_-]+$/u.test(target)) {
    throw Error('Set an explicit disposable test repository and enable draft PR creation')
  }
  const REPO = 'https://github.com/' + target + '.git'
  test.setTimeout(20 * 60_000)
  const app = await StachetaApp.launch()
  try {
    await pas(info, app, 'Pornești aplicația', 'Ecranul principal se deschide', () => enterGuest(app))
    const stamp = Date.now().toString(36)
    const w = await pas(info, app, 'Deschizi proiectul depozitului de probă', 'Proiectul e pe main, cu PR-urile ca ciornă', async () => {
      const beta = await project(app, 'beta')
      const parent = path.resolve(app.profileRoot, 'live/projects')
      mkdirSync(parent, { recursive: true })
      const rootDir = path.join(parent, `proba-pr-${stamp}`)
      execFileSync('git', ['clone', '-q', REPO, rootDir], { encoding: 'utf8' })
      await ownedPath(app, rootDir)
      const workspace = (await api(app, '/api/codevalanche/workspaces', 'POST', {
        name: `Proba PR ${stamp}`, rootDir, startRequestId: `csr_drum11_${stamp}`,
        templateId: 'general_code_project', fidelityMode: 'close', primarySource: 'src_prompt', brief: '',
      })).workspace
      const route = `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/git`
      await api(app, route, 'POST', { surface: 'git_settings', patch: { createDraftPullRequests: true } })
      expect((await api(app, route + '?view=settings')).settings.effective.createDraftPullRequests).toBe(true)
      return { ...beta, key: 'proba', name: `Proba PR ${stamp}`, id: workspace.id as string, rootDir }
    })
    const done: { tura: number; ramura: string; pr: string }[] = []
    for (const round of [1, 2, 3]) {
      await pas(info, app, `Tura ${round}: o schimbare, apoi Commit & PR din Activity`, 'Ramură nouă, commit, PR ciornă; Activity arată PR-ul', async () => {
        git(w.rootDir, 'checkout', '-q', 'main')
        const file = `proba-${stamp}-${round}.txt`
        writeFileSync(path.join(w.rootDir, file), `tura ${round}\n`)
        const title = `Proba PR ${stamp} tura ${round}`
        const conversation = (await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(w.id)}/conversations`, 'POST', { title })).conversation
        await openConversation(app, { ...w, conversationId: conversation.id as string })
        await app.page.locator('[aria-controls="codevalanche-studio-activity-summary"]').first().click()
        const panel = app.page.locator('#codevalanche-studio-activity-summary')
        await expect(panel.getByTestId('conversation-commit-and-pr-button')).toBeVisible({ timeout: 30_000 })
        await panel.getByTestId('conversation-commit-and-pr-button').click()
        const confirm = app.page.getByTestId('conversation-pr-confirm')
        await expect(confirm).toBeVisible({ timeout: 30_000 })
        await expect(confirm).toContainText(file)
        await app.page.getByTestId('conversation-pr-confirm-submit').click()
        // Un PR ciornă are rândul lui „PR #N open · Draft” (fără Merge); unul gata de unit are „Merge #N”.
        const merge = panel.getByTestId('conversation-pr-open').or(panel.getByTestId('conversation-pr-merge'))
        await expect(merge.or(panel.getByTestId('conversation-pr-error')).first()).toBeVisible({ timeout: 240_000 })
        const error = panel.getByTestId('conversation-pr-error')
        if (await error.count()) {
          const row = error.locator('[title]').first()
          throw Error(`Commit & PR s-a oprit: ${(await error.innerText()).trim()} | ${(await row.count()) ? await row.getAttribute('title') : ''}`)
        }
        const label = (await merge.first().innerText()).trim()
        expect(label, 'Activity arată PR-ul ciornă').toMatch(/#\d+[\s\S]*Draft/u)
        const branch = git(w.rootDir, 'branch', '--show-current')
        expect(branch, 'PR-ul pleacă de pe o ramură nouă, nu de pe main').not.toBe('main')
        expect(git(w.rootDir, 'log', '-1', '--name-only', '--format=')).toBe(file)
        expect(git(w.rootDir, 'ls-remote', '--heads', 'origin', branch), 'ramura e urcată').toContain(branch)
        expect(git(w.rootDir, 'status', '--porcelain'), 'nicio schimbare rămasă').toBe('')
        // Sol 24 nov (SOL-24n 0003): cardul din stânga arată ramura nouă, nu „main”.
        const card = app.page.locator(`[data-codevalanche-sidebar-row="${conversation.id}"] [data-testid="sidebar-card-branch"]`).first()
        await expect(card, 'cardul din stânga arată ramura nouă').toHaveText(branch, { timeout: 30_000 })
        await panel.screenshot({ path: info.outputPath(`tura-${round}.png`) })
        done.push({ tura: round, ramura: branch, pr: label })
        return done.at(-1)
      })
    }
    info.annotations.push({ type: 'pr-uri', description: JSON.stringify(done) })
  } finally { await app.stop() }
})
