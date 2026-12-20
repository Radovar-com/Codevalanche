import { expect, type Page } from '@playwright/test'

export type SwitchProject = { id: string; key: string; name: string; markerPath: string }
type Identity = {
  workspaceId: string | null
  sidebarWorkspaceId: string | null
  targetVisible: boolean
  otherVisible: boolean
  filePath: string
  workspaceLabel: string
  source: string
  render?: { filesBodyPresent: boolean; filesOpen: boolean; routeFileMatches: boolean; routeCodeTab: boolean }
}

export function createSwitchDeadline(now = () => performance.now(), budgetMs = 5000) {
  const started = now()
  return {
    remaining() { const left = Math.floor(budgetMs - (now() - started)); if (left <= 0) throw new Error(`Schimbarea a depășit limita de ${budgetMs / 1000} secunde.`); return left },
    elapsed: () => now() - started,
  }
}

export function assertProjectIdentity(snapshot: Identity, target: SwitchProject) {
  const checks = {
    workspaceUrl: snapshot.workspaceId === target.id,
    sidebarWorkspace: snapshot.sidebarWorkspaceId === target.id,
    targetMarker: snapshot.targetVisible,
    otherMarkerHidden: !snapshot.otherVisible,
    fileBreadcrumb: snapshot.filePath === target.markerPath,
    workspaceLabel: snapshot.workspaceLabel.includes(target.name),
    editorSource: snapshot.source.trim() === `PLAYLIST_${target.key.toUpperCase()}`,
  }
  if (Object.values(checks).some(value => !value)) {
    const witness = { checks, render: snapshot.render }
    throw new Error(`Interfața nu păstrează identitatea proiectului, markerului și sursei cerute. ${JSON.stringify(witness)}`)
  }
}

const tab = (page: Page, project: SwitchProject) => page.getByTestId('project-tab').filter({ has: page.getByText(project.name, { exact: true }) })
const markerId = (project: SwitchProject) => `playlist-file-${encodeURIComponent(project.markerPath)}`

async function readyProject(page: Page, target: SwitchProject, other: SwitchProject, left: () => number) {
  await expect.poll(() => new URL(page.url()).searchParams.get('workspaceId'), { timeout: left(), intervals: [25, 50] }).toBe(target.id)
  await expect(page.getByTestId('sidebar-project-focus')).toHaveAttribute('data-workspace-id', target.id, { timeout: left() })
  await expect(tab(page, target)).toHaveAttribute('aria-selected', 'true', { timeout: left() })
  const filesButton = page.getByTestId('codevalanche-pane-bar-files')
  await filesButton.click({ trial: true, timeout: left() })
  if (await filesButton.getAttribute('aria-pressed', { timeout: left() }) !== 'true') await filesButton.click({ timeout: left() })
  const files = page.getByTestId('codevalanche-pane-files-body')
  await expect(files).toBeVisible({ timeout: left() })
  const marker = files.getByTestId(markerId(target))
  await expect(marker).toBeVisible({ timeout: left() })
  await marker.click({ timeout: left() })
  await expect(files.getByTestId('codevalanche-studio-file-breadcrumb-path')).toHaveText(target.markerPath, { timeout: left() })
  await expect(files.locator('.cm-content')).toHaveText(`PLAYLIST_${target.key.toUpperCase()}`, { timeout: left() })
  await expect(files.getByTestId(markerId(other))).not.toBeVisible({ timeout: left() })
}

/** Open through the same Home/project cards a person uses; never navigate by URL. */
export async function prepareProjectTabs(page: Page, projects: readonly SwitchProject[]) {
  expect(projects).toHaveLength(2)
  for (const target of projects) {
    const deadline = createSwitchDeadline(() => performance.now(), 30_000)
    await page.getByTestId('project-tab-home').click({ timeout: deadline.remaining() })
    const home = page.getByTestId('board-projects')
    await expect(home).toBeVisible({ timeout: deadline.remaining() })
    await home.getByRole('button', { name: target.name, exact: true }).click({ timeout: deadline.remaining() })
    await expect(tab(page, target)).toHaveCount(1, { timeout: deadline.remaining() })
    await readyProject(page, target, projects.find(project => project.id !== target.id)!, deadline.remaining)
  }
}

async function readIdentity(page: Page, target: SwitchProject, other: SwitchProject, timeout: number): Promise<Identity> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      page.evaluate(({ targetId, otherId, markerPath }) => {
        const files = document.querySelector('[data-testid="codevalanche-pane-files-body"]')
        const byId = (id: string) => [...(files?.querySelectorAll('[data-testid]') ?? [])].find(element => element.getAttribute('data-testid') === id)
        const visible = (element: Element | undefined) => !!element && element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden'
        const breadcrumb = files?.querySelector('[data-testid="codevalanche-studio-file-breadcrumb-path"]')
        const route = new URL(location.href).searchParams
        return {
          workspaceId: route.get('workspaceId'),
          sidebarWorkspaceId: document.querySelector('[data-testid="sidebar-project-focus"]')?.getAttribute('data-workspace-id') ?? null,
          targetVisible: visible(byId(targetId)), otherVisible: visible(byId(otherId)),
          filePath: breadcrumb?.textContent?.trim() ?? '', workspaceLabel: breadcrumb?.closest('nav')?.textContent ?? '',
          source: files?.querySelector('.cm-content')?.textContent ?? '',
          render: {
            filesBodyPresent: files !== null,
            filesOpen: document.querySelector('[data-testid="codevalanche-pane-bar-files"]')?.getAttribute('aria-pressed') === 'true',
            routeFileMatches: route.get('path') === markerPath,
            routeCodeTab: route.get('tab') === 'code',
          },
        }
      }, { targetId: markerId(target), otherId: markerId(other), markerPath: target.markerPath }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Citirea identității a depășit limita schimbării.')), timeout) }),
    ])
  } finally { if (timer) clearTimeout(timer) }
}

/** One budget includes the actual tab click, Files readiness and stable identity. */
export async function switchProjectTab(page: Page, target: SwitchProject, other: SwitchProject) {
  const deadline = createSwitchDeadline()
  await tab(page, target).click({ timeout: deadline.remaining() })
  await readyProject(page, target, other, deadline.remaining)
  const stableUntil = performance.now() + 350
  do {
    assertProjectIdentity(await readIdentity(page, target, other, deadline.remaining()), target)
    if (performance.now() >= stableUntil) break
    await new Promise(resolve => setTimeout(resolve, Math.min(25, deadline.remaining())))
  } while (true)
  const elapsed = deadline.elapsed()
  expect(elapsed).toBeLessThanOrEqual(5000)
  return Math.round(elapsed)
}
