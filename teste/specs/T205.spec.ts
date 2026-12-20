import { test, expect } from '../fixtures/installed'
import { modelsInventory } from '../lib/user-journeys'
import { settings } from './areas/i'

test('T205 @P2 — Codex și Claude autentificate nu devin Out of date după restart', async ({ app }, info) => {
  const before = (await modelsInventory(app, 'fresh')).entries.filter(row => row.kind === 'native_account' && ['codex', 'anthropic-cli'].includes(row.driverId))
  expect(before).toHaveLength(2)
  await info.attach('Autentificarea declarată înainte de restart', { body: Buffer.from(JSON.stringify(before.map(row => ({ driverId: row.driverId, authState: row.stateVector.auth.state })))), contentType: 'application/json' })
  try {
    await app.restart()
    await app.page.evaluate(drivers => {
      const host = window as Window & { __playlistAuthDiagnostics?: { restore: () => void; events: Record<string, unknown>[] } }
      const original = window.fetch
      const events: Record<string, unknown>[] = []
      const label = (value: unknown) => typeof value === 'string' && /^[a-z][a-z0-9_]{0,100}$/u.test(value) ? value : null
      host.__playlistAuthDiagnostics = { restore: () => { window.fetch = original }, events }
      window.fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.href)
        const watched = url.pathname === '/api/codevalanche-desktop/connections/auth-observation'
        if (!watched) return original.call(window, input, init)
        let driverId: string | null = null
        try { driverId = drivers.find(row => row.connectionId === JSON.parse(String(init?.body)).connectionId)?.driverId ?? null } catch { /* Never retain the request body. */ }
        const started = performance.now()
        const event: Record<string, unknown> = { driverId, completed: false }
        events.push(event)
        try {
          const response = await original.call(window, input, init)
          event.httpStatus = response.status
          void response.clone().json().then(body => {
            const account = body.verification?.descriptiveVerificationContext?.context?.accountId
            Object.assign(event, { completed: true, elapsedMs: Math.round(performance.now() - started),
              authentication: label(body.authentication), errorCode: label(body.error?.code ?? body.error),
              receiptState: label(body.verification?.receipt?.state), receiptFacet: label(body.verification?.receipt?.facet),
              contextAccountPresent: account === null ? false : typeof account === 'string' ? account.length > 0 : null })
          }).catch(() => { event.responseUnreadable = true })
          return response
        } catch (error) { event.requestFailed = true; throw error }
      }
    }, before.map(row => ({ connectionId: row.connectionId, driverId: row.driverId })))
    await settings(app)
    for (const entry of before) {
      await app.page.getByTestId('ai-connections-nav').locator(`button[data-connection-id=${JSON.stringify(entry.connectionId)}]`).click()
      const details = app.page.getByTestId('ai-connection-details')
      await expect(details).toHaveAttribute('data-connection-id', entry.connectionId)
      await expect(details.getByTestId('ai-connection-state')).toHaveText(/^(Signed in|Autentificat)$/u)
      await expect(details).not.toContainText(/Out of date|Neactualizat|CV-[A-Z]+-\d+/u)
    }
    const after = (await modelsInventory(app, 'fresh')).entries.filter(row => before.some(old => old.connectionId === row.connectionId))
    expect(after.map(row => row.connectionId).sort()).toEqual(before.map(row => row.connectionId).sort())
    for (const row of after) expect(row.stateVector.auth.state).toBe('authenticated')
  } finally {
    const observations = await app.page.evaluate(() => {
      const value = (window as Window & { __playlistAuthDiagnostics?: { restore: () => void; events: Record<string, unknown>[] } }).__playlistAuthDiagnostics
      value?.restore()
      return value?.events ?? []
    }).catch(() => [])
    await info.attach('Observarea oficială, numai stare și durată', { body: Buffer.from(JSON.stringify(observations)), contentType: 'application/json' })
    const after = await modelsInventory(app, 'fresh').catch(() => null)
    await info.attach('Starea publică a conexiunilor după restart', { body: Buffer.from(JSON.stringify(after?.entries.filter(row => before.some(old => old.connectionId === row.connectionId)).map(row => {
      const facets = Object.entries(row.stateVector).flatMap(([name, value]) => value !== null && typeof value === 'object' && 'state' in value ? [[name, value.state]] : [])
      return { driverId: row.driverId, facets: Object.fromEntries(facets), mutationState: row.stateVector.mutationState }
    }) ?? [])), contentType: 'application/json' })
  }
})
