import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { api, enterGuest, openConversation, ownedPath, project } from '../lib/user-journeys.ts'
import { pas } from './pas.ts'

// Drumul 8 (1.1.73.11, cerut de Maintainer pe 23 nov): panoul Activity arată adevărul despre folder
// (nu „nu e disponibil” pe un proiect normal), iar „Commit & PR” stă în Activity, ca rând,
// nu ca buton mare în antetul chatului.
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

test('Activity arată schimbările și Git-ul proiectului, iar Commit & PR stă acolo (Claude)', async ({}, info) => {
  test.setTimeout(10 * 60_000)
  const app = await StachetaApp.launch()
  try {
    await pas(info, app, 'Pornești aplicația', 'Ecranul principal se deschide', () => enterGuest(app))
    const w = await pas(info, app, 'Deschizi un proiect Git cu o schimbare nesalvată', 'Conversația e gata', async () => {
      const beta = await project(app, 'beta')
      const stamp = Date.now().toString(36)
      const rootDir = await ownedPath(app, path.resolve(app.profileRoot, 'live/projects', `activity-${stamp}`))
      const remote = path.resolve(app.profileRoot, 'live/remotes', `activity-${stamp}.git`)
      mkdirSync(rootDir, { recursive: true })
      mkdirSync(remote, { recursive: true })
      git(remote, 'init', '--bare', '-q')
      git(rootDir, 'init', '-q', '-b', 'main')
      writeFileSync(path.join(rootDir, 'README.md'), 'Activity\n')
      git(rootDir, 'add', 'README.md')
      git(rootDir, '-c', 'user.name=Drum', '-c', 'user.email=drum@local', 'commit', '-q', '-m', 'start')
      git(rootDir, 'remote', 'add', 'origin', remote)
      writeFileSync(path.join(rootDir, 'schimbare.txt'), 'o schimbare\n')
      await ownedPath(app, rootDir)
      const workspace = (await api(app, '/api/codevalanche/workspaces', 'POST', {
        name: 'Activity', rootDir, startRequestId: `csr_drum08_${stamp}`,
        templateId: 'general_code_project', fidelityMode: 'close', primarySource: 'src_prompt', brief: '',
      })).workspace
      const route = `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}`
      const conversation = (await api(app, `${route}/conversations`, 'POST', { title: 'Activity' })).conversation
      const target = { ...beta, key: 'activity', name: 'Activity', id: workspace.id as string, rootDir, conversationId: conversation.id as string }
      await openConversation(app, target)
      return target
    })
    await pas(info, app, 'Te uiți la antetul chatului', '„Commit & PR” nu mai e un buton mare în antet', async () => {
      await expect(app.page.locator('[data-conversation-header]')).toBeVisible()
      await expect(app.page.locator('[data-conversation-header-rows] [data-testid="conversation-commit-and-pr-button"]')).toHaveCount(0)
    })
    await pas(info, app, 'Deschizi Activity', 'Schimbarea, starea Git și rândul Commit & PR se văd, fără „nu e disponibil”', async () => {
      await app.page.locator('[aria-controls="codevalanche-studio-activity-summary"]').first().click()
      const panel = app.page.locator('#codevalanche-studio-activity-summary')
      await expect(panel).toBeVisible()
      // Secțiunea Git apare doar când starea e citită; apoi niciun rând „nu e disponibil”.
      await expect(panel.locator('section[aria-label="Git activity"]')).toBeVisible({ timeout: 30_000 })
      await expect(panel.getByTestId('conversation-commit-and-pr-button')).toBeVisible({ timeout: 30_000 })
      await expect(panel.getByTestId('conversation-commit-and-pr-button')).toContainText('1')
      await expect(app.page.locator('[data-conversation-header-rows] [data-testid="conversation-commit-and-pr-button"]')).toHaveCount(0)
      await expect(panel.getByText(/isn't available|aren't available/u)).toHaveCount(0)
      // Capturile pentru Maintainer: panoul în modul luminos și în cel întunecat.
      for (const scheme of ['light', 'dark'] as const) {
        await app.page.emulateMedia({ colorScheme: scheme })
        await expect(app.page.locator('html')).toHaveAttribute('data-theme-variant', scheme)
        await panel.screenshot({ path: info.outputPath(`activity-${scheme}.png`) })
      }
      await app.page.emulateMedia({ colorScheme: null })
      return { proiect: w.id }
    })
    await pas(info, app, 'Apeși rândul Commit & PR, apoi Anulează', 'Se deschide confirmarea cu fișierele, iar Anulează o închide fără commit', async () => {
      const panel = app.page.locator('#codevalanche-studio-activity-summary')
      await panel.getByTestId('conversation-commit-and-pr-button').click()
      const confirm = app.page.getByTestId('conversation-pr-confirm')
      await expect(confirm).toBeVisible({ timeout: 30_000 })
      await expect(app.page.getByTestId('conversation-pr-confirm-submit')).toBeVisible()
      await app.page.getByTestId('conversation-pr-confirm-cancel').click()
      await expect(confirm).toBeHidden()
      await expect(panel.getByTestId('conversation-commit-and-pr-button')).toContainText('1')
    })
  } finally { await app.stop() }
})
