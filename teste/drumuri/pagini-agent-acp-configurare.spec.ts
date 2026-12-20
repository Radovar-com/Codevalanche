// Opens QA lane 3 in a visible window so the owner can add one ACP connection (for example Kimi Code) with a
// test account. It types nothing and signs in to nothing; it only waits until the inventory offers the connection.
import { expect, test } from '@playwright/test'
import { enterGuest, modelsInventory } from '../lib/user-journeys.ts'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { getEnvironment } from '../../lib/config/environment.ts'
import { pas } from './pas.ts'

type Offer = Awaited<ReturnType<typeof modelsInventory>>['entries'][number]
export function eligibleAcpOffers(entries: readonly Offer[]) {
  return entries.filter(row => row.harnessId === 'acp' && row.driverId === 'acp' && row.externalAgent?.protocolVersion === 1
    && row.externalAgent.canInitialize === true && row.externalAgent.agentId !== 'dedicated:antigravity')
}

const { STACHETA_PAGINI_ETAPA, STACHETA_PAGINI_ACP } = getEnvironment()
if (STACHETA_PAGINI_ETAPA === '1' && STACHETA_PAGINI_ACP === 'acpconfig') {
  test('Pregătești o conexiune ACP pe banda QA 3 (acpconfig)', async ({}, info) => {
    test.setTimeout(25 * 60_000)
    const app = await StachetaApp.launch(3)
    try {
      await pas(info, app, 'Adaugi în Setări o conexiune ACP cu un cont de probă', 'Inventarul benzii 3 oferă o conexiune ACP care se poate inițializa', async () => {
        await enterGuest(app)
        console.log('Fereastra QA 3 este deschisă. În Setări, adaugă o conexiune ACP (de exemplu Kimi Code) cu un cont de probă. Aștept 20 de minute.')
        await expect.poll(async () => eligibleAcpOffers((await modelsInventory(app)).entries).length,
          { timeout: 20 * 60_000, intervals: [2000, 5000] }).toBeGreaterThan(0)
        const offers = eligibleAcpOffers((await modelsInventory(app)).entries)
        return { inRaport: { conexiuni: offers.map(row => ({ connectionId: row.connectionId, agent: row.externalAgent?.agentId })) } }
      })
    } finally { await app.stop() }
  })
}
