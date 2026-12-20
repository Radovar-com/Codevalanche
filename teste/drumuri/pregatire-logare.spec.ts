import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { api, enterGuest } from '../lib/user-journeys.ts'

// O singură dată pe profilul de drumuri păstrat: pornește logarea aplicației (Codex sau, cu DRUMURI_LOGARE=claude-primary, Claude) (fereastra de logare
// OpenAI se deschide în browserul omului) și așteaptă până 20 de minute să se termine. Robotul nu scrie
// nimic în pagina de logare; omul apasă Sign in și se loghează.
const source = process.env.DRUMURI_LOGARE ?? 'codex-primary'
test(`pregătire: logare ${source} în profilul de drumuri`, async () => {
  test.setTimeout(25 * 60_000)
  const app = await StachetaApp.launch()
  const out = process.env.STACHETA_REZULTATE!
  try {
    await enterGuest(app)
    const started = await api(app, '/api/codevalanche-desktop/connections/native-setup', 'POST', { action: 'start', requestId: randomUUID(), source, intent: 'login' }) as any
    const setup = started.setup
    console.log('LOGIN', JSON.stringify({ state: setup?.state, observation: setup?.observation, error: setup?.error ?? null }))
    await app.page.screenshot({ path: path.join(out, 'logare-pornita.png') })
    let last: any = setup
    await expect.poll(async () => {
      const answer = await api(app, `/api/codevalanche-desktop/connections/native-setup?${new URLSearchParams({ flowId: setup.flowId, configuredConnectionId: setup.configuredConnectionId })}`) as any
      last = answer.setup
      return last?.state
    }, { timeout: 20 * 60_000, intervals: [2000] }).not.toMatch(/^(waiting|pending|running|starting)$/u)
    console.log('GATA', JSON.stringify({ state: last?.state, observation: last?.observation, error: last?.error ?? null }))
    expect(last?.observation).toBe('authenticated')
  } finally { await app.stop() }
})
