import { expect } from '@playwright/test'
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { PLAYLIST_TEST_IDS as ids } from '../../components/ui/test-ids'
import { classifyCodevalancheModelSelection } from '../../lib/ai/codevalancheProviderContracts'
import { sanitizeCodevalancheModelPickerTestId as pickerId } from '../../app/studio/_components/codevalancheStudioModelPickerGroups'
import { readPlaylistModelsResponse } from '../../teste/lib/models-response'
import { finish, history, openConversation, response, selectPermission, send, type BaselineProject } from '../../teste/lib/user-journeys'
import type { StachetaApp } from '../../teste/stacheta/aplicatie'
import { measureTurn, summarize, type Timing, type ClickClock } from './turn-metrics'

async function chooseSonnet(app: StachetaApp, model: string, project: BaselineProject) {
  if (!/^claude-sonnet-\d+(?:-\d+)*$/u.test(model)) throw Error('Explicit Sonnet required')
  await response(app, '/api/codevalanche-desktop/connections/native-setup', 'POST',
    { action: 'start', requestId: crypto.randomUUID(), source: 'claude-primary', intent: 'observe' })
  const inventory = async () => {
    const snapshot = await response(app, '/api/codevalanche-desktop/models?fresh=1')
    const all = readPlaylistModelsResponse(snapshot)!.entries.filter(row =>
      row.driverId === 'anthropic-cli' && row.harnessId === 'claude-code')
    const entries = all.filter(row => row.kind === 'native_account' && row.method === 'official_login')
    const catalogue = (snapshot.data as { models?: { modelChoice?: { modelId: string, connectionId: string,
      driverId: string, harnessId: string } }[] }).models ?? []
    const offered = catalogue.map(row => row.modelChoice).filter(choice => choice?.modelId === model &&
      choice.driverId === 'anthropic-cli' && choice.harnessId === 'claude-code')
    const legacy = entries[0]?.legacyConnectionId
    const bound = Boolean(legacy && all.filter(row => row.legacyConnectionId === legacy).length === 1 &&
      offered.length === 1 && offered[0]?.connectionId === legacy)
    return { entries, bound, legacy }
  }
  let stable = '', since = 0
  await expect.poll(async () => {
    const { entries: rows, legacy } = await inventory()
    const id = rows.length === 1 ? [rows[0]!.connectionId, legacy].join('/') : ''
    if (stable !== id) { stable = id; since = Date.now() }
    return Boolean(stable) && Date.now() - since >= 3000
  }, { timeout: 90_000, intervals: [1000] }).toBe(true)
  const { entries: rows, bound, legacy } = await inventory()
  expect(rows).toHaveLength(1)
  const connection = rows[0]!
  expect([connection.connectionId, legacy].join('/') === stable).toBe(true)
  const ref = connection.modelReferences.find(row => {
    const selected = classifyCodevalancheModelSelection(row.modelId)
    const exact = row.choice
    return selected.kind === 'qualified' && selected.driverId === 'anthropic-cli' && selected.modelId === model &&
      (!exact || (exact.connectionId === connection.connectionId && exact.harnessId === 'claude-code' &&
        exact.driverId === 'anthropic-cli' && exact.modelId === model))
  })
  if (!ref) throw Error('Requested Sonnet absent from the official connection')
  const page = app.page
  await openConversation(app, project)
  await page.getByTestId(ids.modelTrigger).click()
  const all = page.getByTestId(ids.allModels)
  if (await all.isVisible()) await all.click()
  await expect(page.getByTestId(ids.modelMenu)).toBeVisible()
  // The CLI's default home may expose only the catalogue model. Its exact
  // account must be the unique alias on this same official inventory row.
  const expectedId = ref.choice?.connectionId ?? (bound ? legacy : null)
  if (!expectedId) throw Error('No unique native Sonnet binding in the fresh catalogue, alias present=' + Boolean(legacy))
  const target = ref.choice
    ? page.getByTestId(ids.configuredModel('claude-code', expectedId, ref.modelId))
    : page.getByTestId('codevalanche-model-picker-option-' + pickerId(ref.modelId))
  if (!await target.isVisible()) await page.getByRole('tab', { name: 'Claude', exact: true }).click()
  await target.click({ timeout: 30_000 })
  await expect(page.getByTestId(ids.modelMenu)).not.toBeVisible()
  await selectPermission(app, 'claude-code', 'ask')
  return expectedId
}

// Attach before send() fills the composer. Event time excludes the harness'
// history lookup and Playwright's own wait for the control to be enabled.
type Instrumented = Window & { benchTurn?: ClickClock }
async function arm(app: StachetaApp, expected: string) {
  await app.page.evaluate(({ send, message, body, expected }) => {
    const target = '[data-testid="' + send + '"]'
    const bubbles = '[data-testid="' + message + '"]'
    const responses = '[data-testid="' + body + '"]'
    const prior = new Set([...document.querySelectorAll(bubbles)].map(node => node.getAttribute('data-message-id')))
    const click = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest(target) || !event.isTrusted) return
      window.removeEventListener('click', click, true)
      const now = performance.now()
      const wall = Date.now()
      const delay = Math.round(Math.max(0, now - event.timeStamp))
      const clock = { click: wall - delay, text: 0, delay, skew: Math.round(wall - performance.timeOrigin - now) }
      ;(window as Instrumented).benchTurn = clock
      const frame = () => {
        if (Date.now() - wall > 160_000) return
        const article = [...document.querySelectorAll(bubbles)].at(-1)
        if (document.visibilityState === 'visible' && article && !prior.has(article.getAttribute('data-message-id'))) {
          const answer = [...article.querySelectorAll<HTMLElement>(responses)].at(-1)
          if (answer && answer.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
            const rect = answer.getBoundingClientRect()
            const words = answer.innerText.trim()
            if (rect.height && rect.width && rect.bottom > 0 && rect.top < innerHeight &&
                rect.right > 0 && rect.left < innerWidth && words && expected.startsWith(words)) {
              clock.text = Date.now()
              return
            }
          }
        }
        requestAnimationFrame(frame)
      }
      requestAnimationFrame(frame)
    }
    delete (window as Instrumented).benchTurn
    window.addEventListener('click', click, true)
  }, { send: ids.send, message: ids.assistantMessage, body: ids.assistantBody, expected })
}

async function observed(app: StachetaApp, expected: string) {
  const page = app.page
  await expect(page.getByTestId(ids.assistantMessage).last().getByTestId(ids.assistantBody).last()).toHaveText(expected)
  await expect.poll(() => page.evaluate(() => (window as Instrumented).benchTurn?.text ?? 0)).toBeGreaterThan(0)
  return page.evaluate(() => (window as Instrumented).benchTurn!)
}

function trace(file: string, id: string, interval: number, clock: ClickClock): Timing {
  const entries = readFileSync(file, 'utf8').trim().split(/\r?\n/u)
    .filter(line => line.includes('turn_start.timing') && line.includes(id))
    .map(line => JSON.parse(line)).filter(row => row.runId === id && row.step === 'turn_start.timing')
  expect(entries).toHaveLength(1)
  return measureTurn(entries[0], interval, clock)
}

export async function measureSends(app: StachetaApp, results: string, project: BaselineProject) {
  const labRoot = path.resolve(results, '../template/roaming/creator-desktop-test/live/projects')
  expect(project.key).toBe('idle')
  expect(path.dirname(realpathSync(project.rootDir))).toBe(realpathSync(labRoot))
  expect(path.basename(project.rootDir)).toMatch(/^examen-idle-[a-z0-9]+$/u)
  await openConversation(app, project)
  expect((await history(app, project)).length).toBe(0)
  const model = process.env.BENCH_SONNET!
  const account = await chooseSonnet(app, model, project)
  await app.page.bringToFront()
  let previous = 0
  const rows: Timing[] = []
  // A single unscored primer, then ten 30 s intervals and five 65 s intervals.
  for (let i = 0; i <= 15; i++) {
    if (previous) await sleep(Math.max(0, previous + (i <= 10 ? 30_000 : 65_000) - Date.now()))
    const url = new URL(app.page.url())
    expect(url.searchParams.get('workspaceId')).toBe(project.id)
    expect(url.searchParams.get('conversationId')).toBe(project.conversationId)
    await expect(app.page.getByTestId(ids.modelTrigger)).toHaveAttribute('aria-label', /sonnet/i)
    await expect(app.page.getByTestId(ids.permissionTrigger)).toHaveAttribute('data-permission-mode', 'manual')
    await expect(app.page.getByTestId('codevalanche-companion-pet')).toHaveCount(0)
    const expected = 'OK' + i
    await arm(app, expected)
    const id = await send(app, project, 'Reply only ' + expected + '. No tools or files.')
    const result = await finish(app, id, 'claude-code')
    const clock = await observed(app, expected)
    const delta = previous ? clock.click - previous : 0
    if (i > 0) expect(i <= 10 ? delta >= 20_000 && delta <= 40_000 : delta > 60_000).toBe(true)
    previous = clock.click
    const choice = result.state!.engine!.modelChoice!
    expect(choice.modelId).toBe(model)
    expect(choice.driverId).toBe('anthropic-cli')
    expect(choice.connectionId === account).toBe(true)
    expect(await history(app, project)).toHaveLength(i + 1)
    const timing = trace(path.join(app.profileRoot, 'live/logs/run-trace.log'), id, delta, clock)
    appendFileSync(path.join(results, 'turns.jsonl'), JSON.stringify({ i, model, ...timing }) + '\n')
    if (i) rows.push(timing)
  }
  writeFileSync(path.join(results, 'sends.json'), JSON.stringify({
    model, short: summarize(rows.slice(0, 10)), spaced: summarize(rows.slice(10)), all: summarize(rows),
  }, null, 2))
}
