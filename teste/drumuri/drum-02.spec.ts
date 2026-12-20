import { expect, test } from '@playwright/test'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { approvalCount, approveOnce, claudeApprovalTask, commandPrompt, expectFile, finish, freshConversation, ids, openConversation, seedBaseline, selectHarness, selectPermission, send, type Harness } from '../lib/user-journeys.ts'
import { pas } from './pas.ts'

// Drumul 2: dai o sarcină. Scrii un mesaj, agentul lucrează, cere aprobare, o dai, primești răspunsul.
for (const harness of ['codex', 'claude-code'] as Harness[]) {
  test(`Drum 2 — sarcină cu aprobare pe ${harness === 'codex' ? 'Codex' : 'Claude'}`, async ({}, info) => {
    test.setTimeout(8 * 60_000)
    const app = await StachetaApp.launch()
    try {
      await pas(info, app, 'Pornești aplicația', 'Ecranul principal se deschide', () => seedBaseline(app, false))
      const code = harness === 'codex' ? 'D2X' : 'D2C'
      const w = await pas(info, app, 'Deschizi o conversație nouă în proiect', 'Conversația goală e pe ecran', async () => {
        const w = await freshConversation(app, harness, code)
        await openConversation(app, w)
        return w
      })
      await pas(info, app, 'Alegi agentul și „Întreabă înainte”', 'Modelul agentului e ales, permisiunea cere aprobare', async () => {
        await selectHarness(app, harness)
        await selectPermission(app, harness, 'ask')
      })
      // Pe Claude cererea de aprobare vine de la o scriere pe care Claude o întreabă la oricine (vezi
      // claudeApprovalTask); comanda PowerShell nu mai întreabă când setările omului o permit deja.
      const task = harness === 'claude-code' ? claudeApprovalTask('drum2.txt', `DRUM2_${code}_OK`)
        : { relative: 'drum2.txt', content: `DRUM2_${code}_OK\n`, prompt: commandPrompt('drum2.txt', `DRUM2_${code}_OK\n`) }
      const runId = await pas(info, app, 'Trimiți sarcina', 'Agentul pornește o singură tură', () => send(app, w, task.prompt))
      await pas(info, app, 'Agentul cere aprobare', 'Apare cardul de aprobare cu o comandă citibilă, nu cod brut', async () => {
        await approveOnce(app, runId)
      })
      const result = await pas(info, app, 'Primești răspunsul', 'Tura se încheie, răspunsul e pe ecran, fișierul există exact', async () => {
        const result = await finish(app, runId, harness)
        expect(approvalCount(result), 'evenimentele turei: ' + [...new Set((result.events ?? []).map(event => event.kind))].join(',') + ' (' + (result.events ?? []).length + ')').toBeGreaterThan(0)
        expect(result.state!.pendingApprovalIds).toHaveLength(0)
        await expectFile(app, w, task.relative, task.content)
        return result
      })
      await pas(info, app, 'Rândul aprobării rămâne citibil', 'Istoricul nu arată JSON brut', async () => {
        const rows = await app.page.getByTestId(ids.assistantMessage).allInnerTexts()
        expect(rows.join('\n')).not.toMatch(/\{"(command|Path|path)":/u)
        return result
      })
    } finally { await app.stop() }
  })
}
