import { test, expect } from '../fixtures/installed'
import type { Page } from '@playwright/test'
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from '../../lib/localization/bundles/enStudio'
import { CODEVALANCHE_STUDIO_MESSAGES_RO } from '../../lib/localization/bundles/roStudio'
import { finish, ids, openConversation, readRun, send } from '../lib/user-journeys'
import { expectLive, previewPrerequisites, stopServer } from './areas/f'
import { report, startRegressionServer } from './areas/i'

previewPrerequisites()
test('T227 @P2 — Codex Preview păstrează ambele mesaje fără avertisment de sincronizare', async ({ app }, info) => {
  test.setTimeout(300_000)
  const knownWarnings = [CODEVALANCHE_STUDIO_MESSAGES_EN['studio.run.lastMessageNotSynced'], CODEVALANCHE_STUDIO_MESSAGES_RO['studio.run.lastMessageNotSynced']]
  let syncWarningSeen = false
  let observerReadFailed = false
  let canonicalBeforeRestart = false, canonicalAfterRestart = false
  const watched = new Set<Page>()
  // Only a boolean crosses this binding. No toast text, page text, request body or secret is stored.
  const install = (warnings: string[]) => {
    const surface = window as any
    if (surface.__playlistI227SyncWatch) return
    const state = { seen: false, sample: () => {}, disconnect: () => {} }
    const inspect = (node: Node | null) => {
      if (!node) return
      const element = node instanceof Element ? node : node.parentElement
      if (!element) return
      const enclosing = element.closest('[data-sonner-toast]')
      const candidates = [...(enclosing ? [enclosing] : []), ...element.querySelectorAll('[data-sonner-toast]')]
      if (candidates.some(toast => warnings.some(warning => (toast.textContent ?? '').includes(warning)))) {
        state.seen = true
        if (typeof surface.__playlistI227SyncWarning === 'function') void surface.__playlistI227SyncWarning(true)
      }
    }
    state.sample = () => inspect(document.documentElement)
    const observer = new MutationObserver(records => {
      for (const record of records) {
        inspect(record.target)
        for (const node of [...record.addedNodes, ...record.removedNodes]) inspect(node)
      }
    })
    state.disconnect = () => observer.disconnect()
    surface.__playlistI227SyncWatch = state
    observer.observe(document, { childList: true, subtree: true, characterData: true })
    state.sample()
  }
  const watch = async (page: Page) => {
    if (watched.has(page)) return
    watched.add(page)
    await page.exposeBinding('__playlistI227SyncWarning', (_source, seen: unknown) => { if (seen === true) syncWarningSeen = true })
    await page.addInitScript(install, knownWarnings)
    await page.evaluate(install, knownWarnings)
  }
  const sample = async () => {
    const state = await app.page.evaluate(() => {
      const watch = (window as any).__playlistI227SyncWatch
      if (!watch) return { armed: false, seen: false }
      watch.sample()
      return { armed: true, seen: watch.seen as boolean }
    })
    expect(state.armed, 'Observatorul avertismentului trebuie să fie activ pe fiecare document al probei.').toBe(true)
    syncWarningSeen ||= state.seen
  }
  app.events.on('page', watch)
  let server: Awaited<ReturnType<typeof startRegressionServer>> | undefined
  let serverStopped = false
  try {
    await watch(app.page)
    server = await startRegressionServer(app, 'codex', 'T227')
    await expectLive(app, server)
    const canonicalMessages = async () => (await report(app, server!.workspace))
      .filter(row => row.kind === 'user' || row.kind === 'agent').map(row => ({ kind: row.kind, body: row.body }))
    let firstMessages: Awaited<ReturnType<typeof canonicalMessages>> = []
    await expect.poll(async () => {
      firstMessages = await canonicalMessages()
      return firstMessages.map(row => row.kind)
    }, { timeout: 15_000 }).toEqual(['user', 'agent'])
    expect(firstMessages[0]).toEqual({ kind: 'user', body: server.firstPrompt })
    // Commentary is part of the durable assistant message. Preserve it byte for byte.
    expect(firstMessages[1]!.body.endsWith(server.firstReply)).toBe(true)
    const lastReply = 'SECOND_T227'
    const lastPrompt = `Reply exactly ${lastReply}. Leave the existing managed Preview server running unchanged. Do not use tools, edit files, install anything, restart or replace the server.`
    const secondRunId = await send(app, server.workspace, lastPrompt)
    await finish(app, secondRunId, 'codex')
    expect(secondRunId).not.toBe(server.firstRunId)
    await expect(app.page.getByTestId(ids.assistantMessage).last().getByTestId(ids.assistantBody).last()).toHaveText(lastReply)
    await expectLive(app, server)
    await sample()
    const expected = [
      ...firstMessages,
      { kind: 'user', body: lastPrompt }, { kind: 'agent', body: lastReply },
    ]
    // Persistence runs in the background independently of finished. Use the existing short reconciliation budget.
    await expect.poll(canonicalMessages, { timeout: 15_000 }).toEqual(expected)
    canonicalBeforeRestart = true
    await sample()
    await stopServer(app, server); serverStopped = true
    await app.restart()
    await openConversation(app, server.workspace)
    await sample()
    await expect(app.page.getByTestId(ids.userMessage).last()).toContainText(lastPrompt)
    await expect(app.page.getByTestId(ids.assistantMessage).last().getByTestId(ids.assistantBody).last()).toHaveText(lastReply)
    expect(await canonicalMessages()).toEqual(expected)
    canonicalAfterRestart = true
    for (const runId of [server.firstRunId, secondRunId]) expect((await readRun(app, runId)).state?.status).toBe('finished')
    await sample()
  } finally {
    app.events.off('page', watch)
    if (!app.page.isClosed()) {
      try { await sample(); await app.page.evaluate(() => (window as any).__playlistI227SyncWatch?.disconnect()) }
      catch { observerReadFailed = true }
    }
    await info.attach('T227-sync-booleans', {
      body: Buffer.from(JSON.stringify({ syncWarningSeen, observerReadFailed, canonicalBeforeRestart, canonicalAfterRestart })), contentType: 'application/json',
    })
    if (server && !serverStopped && app.isRunning()) await stopServer(app, server)
  }
  expect(observerReadFailed, 'Observarea finală nu poate lipsi dintr-un PASS.').toBe(false)
  expect(syncWarningSeen, 'Nicio tură și nicio redeschidere nu trebuie să afișeze avertismentul lastMessageNotSynced.').toBe(false)
})
