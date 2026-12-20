// Treapta 1, pasul 3: click, Enter și gesturile rapide livrează un singur mesaj, inclusiv prima trimitere din New task.
import { expect, test } from '@playwright/test'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { conversatiiProiect, observatieMarcaj, sarcinaNoua, trimiteSiObserva, type FelTrimitere } from '../lib/adevar.ts'
import { verdictTrimitere, type Observatie } from '../lib/adevar-verdict.ts'
import { composerInput, enterGuest, seedBaseline, history, openConversation, selectHarness, selectPermission, type BaselineProject } from '../lib/user-journeys.ts'
import { prepare, report } from '../specs/areas/i.ts'
import { pas } from './pas.ts'

const methods: FelTrimitere[] = ['click', 'enter', 'dublu-click', 'enter-click']

for (const harness of ['codex', 'claude-code'] as const) {
  test(`20 de mesaje prin patru gesturi (${harness === 'codex' ? 'Codex' : 'Claude'})`, async ({}, info) => {
    test.setTimeout(45 * 60_000)
    const app = await StachetaApp.launch()
    const token = crypto.randomUUID().slice(0, 8)
    const problems: string[] = []
    const observedRuns = new Map<string, Set<string>>()
    const records: { w: BaselineProject; text: string; marker: string; observatie: Observatie; runId: string }[] = []
    try {
      const existing = await pas(info, app, 'Deschizi conversația existentă', 'Modelul și permisiunea sunt selectate', async () => {
        await seedBaseline(app, false)
        return prepare(app, harness, 'SEND')
      })
      const baseline = new Set((await history(app, existing)).map(row => row.runId))
      for (let i = 0; i < 20; i++) {
        const mode = methods[i % methods.length]!
        const fresh = Math.floor(i / methods.length) % 2 === 0
        const marker = `PING_${i + 1}_${token}`
        const text = `Reply exactly ${marker}. Nothing else.`
        await pas(info, app, `Runda ${i + 1}: ${mode}, ${fresh ? 'New task' : 'fir existent'}`, 'Un singur răspuns corelat cu o singură tură', async () => {
          const initialConversations = new Set((await conversatiiProiect(app, existing)).map(row => row.id))
          const draft = fresh ? await sarcinaNoua(app, existing) : existing
          if (fresh) {
            await selectHarness(app, harness)
            await selectPermission(app, harness, 'full')
          } else await openConversation(app, existing)
          const before = new Set((await history(app, draft)).map(row => row.runId))
          const resolve = async () => fresh ? new URL(app.page.url()).searchParams.get('conversationId') ?? 'draft-new' : existing.conversationId
          const result = await trimiteSiObserva(app, draft, text, 45_000, mode, resolve)
          const w = { ...draft, conversationId: await resolve() }
          let agent = await observatieMarcaj(app, w, marker, before)
          if (result.runId) await expect.poll(async () => {
            agent = await observatieMarcaj(app, w, marker, before)
            return !agent.pending
          }, { timeout: 120_000, intervals: [250, 500] }).toBe(true).catch(() => undefined)
          const newConversations = (await conversatiiProiect(app, existing)).filter(row => !initialConversations.has(row.id))
          if (result.runId) {
            const observed = observedRuns.get(w.conversationId) ?? new Set<string>()
            observed.add(result.runId)
            observedRuns.set(w.conversationId, observed)
          }
          const resultObservation: Observatie = {
            ...result.observatie,
            corelare: {
              martorAgent: !agent.pending && agent.matching.length === 1 && agent.matching[0] === result.runId,
              efecte: agent.efecte,
              opritDupaTrimitere: mode === 'enter-click' && !!result.runId && agent.anulateDupaCerere.includes(result.runId),
              tureStraine: agent.tureStraine + Number(fresh && newConversations.length > 1),
            },
          }
          const v = verdictTrimitere(resultObservation)
          info.annotations.push({ type: 'trimitere', description: JSON.stringify({ i: i + 1, mode, fresh, w: w.conversationId, runId: result.runId, ...resultObservation, ...v }) })
          if (!v.ok || !result.runId) {
            problems.push(`runda ${i + 1}: ${v.fel}`)
            throw Error(v.fel)
          }
          records.push({ w, text, marker, observatie: resultObservation, runId: result.runId })
        }).catch(error => {
          if (!problems.some(problem => problem.startsWith(`runda ${i + 1}:`))) problems.push(`runda ${i + 1}: ${String(error)}`)
        })
        if (await composerInput(app).inputValue().catch(() => '')) await composerInput(app).fill('')
      }
      await pas(info, app, 'Închizi și redeschizi', 'Fiecare marcaj, bulă salvată și tură există o dată', async () => {
        await app.restart()
        await enterGuest(app)
        const groups = new Map<string, typeof records>()
        for (const record of records) {
          const group = groups.get(record.w.conversationId) ?? []
          group.push(record)
          groups.set(record.w.conversationId, group)
        }
        for (const group of groups.values()) {
          const w = group[0]!.w
          await openConversation(app, w)
          const saved = await report(app, w)
          const all = (await history(app, w)).filter(row => !baseline.has(row.runId))
          const allowed = observedRuns.get(w.conversationId) ?? new Set<string>()
          const unexpected = all.filter(row => !allowed.has(row.runId))
          if (unexpected.length) problems.push(`${w.conversationId}: ture neașteptate ${unexpected.map(row => row.runId).join(', ')}`)
          for (const record of group) {
            const bule = saved.filter(row => row.kind === 'user' && row.body.trim() === record.text).length
            const tureNoi = all.filter(row => row.runId === record.runId).length
            const v = verdictTrimitere({ ...record.observatie, salvat: { bule, tureNoi } })
            info.annotations.push({ type: 'trimitere-salvata', description: JSON.stringify({ marker: record.marker, bule, tureNoi, ...v }) })
            if (!v.ok) problems.push(`${record.marker}: ${v.fel}`)
          }
        }
        expect(problems).toEqual([])
      })
    } finally { await app.stop() }
  })
}
