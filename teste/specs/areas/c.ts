import { expect } from '@playwright/test'
import { api, type JourneyApp, type BaselineProject } from '../../lib/user-journeys'

export const projectTab = (app: JourneyApp, project: { name: string }) => app.page.getByTestId('project-tab').filter({ has: app.page.getByText(project.name, { exact: true }) })

export async function openProject(app: JourneyApp, project: { id: string; name: string }) {
  await app.page.getByTestId('project-tab-home').click()
  const board = app.page.getByTestId('board-projects')
  await expect(board).toBeVisible()
  await board.getByRole('button', { name: project.name, exact: true }).click()
  await expect(app.page.getByTestId('sidebar-project-focus')).toHaveAttribute('data-workspace-id', project.id)
}

export async function expectMarker(app: JourneyApp, project: Pick<BaselineProject, 'id' | 'name' | 'markerPath' | 'key'>, other?: Pick<BaselineProject, 'markerPath'>) {
  await expect(app.page.getByTestId('sidebar-project-focus')).toHaveAttribute('data-workspace-id', project.id)
  await expect(projectTab(app, project)).toHaveCount(1)
  await expect(projectTab(app, project)).toHaveAttribute('aria-selected', 'true')
  const toggle = app.page.getByTestId('codevalanche-pane-bar-files')
  await expect(toggle).toBeVisible()
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click()
  const files = app.page.getByTestId('codevalanche-pane-files-body')
  await files.getByTestId(`playlist-file-${encodeURIComponent(project.markerPath)}`).click()
  await expect(files.getByTestId('codevalanche-studio-file-breadcrumb-path')).toHaveText(project.markerPath)
  await expect(files.locator('.cm-content')).toHaveText(`PLAYLIST_${project.key.toUpperCase()}`)
  if (other) await expect(files.getByTestId(`playlist-file-${encodeURIComponent(other.markerPath)}`)).toHaveCount(0)
  const stored = await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(project.id)}/files?${new URLSearchParams({ path: project.markerPath })}`)
  expect(stored.content).toBe(`PLAYLIST_${project.key.toUpperCase()}\n`)
}
