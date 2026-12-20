import { readCoordinatorMissionRows, startSimulatedMission } from '../lib/mission-journey.ts'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { test, expect } from '../fixtures/installed.ts'
import { history, journey, readRun } from '../lib/user-journeys.ts'
import { assertPlainPath } from '../lib/report-files.mjs'
import { readMissionJournal } from '../lib/mission-scenario.mjs'
import { PLAYLIST_TEST_IDS as ids } from '../../components/ui/test-ids.ts'

const code = 'T403'
const workerTitle = 'QA T403 long-response worker'

const prefix = 'MISSION_FIXTURE_LONG:'
const outputBytes = 1_048_576
const excerptChars = 4_000
const shortenedNote = '[... shortened; the whole answer is in the agent\'s conversation]'
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

test('T403 @P2 — Rezultatul de 1 MiB este scurtat în coordonator, iar UI răspunde', async ({ app }, info) => {
  await journey(info, 'CLI-ul livrează 1 MiB, coordonatorul păstrează markerul în fragmentul de 4.000 de caractere, iar meniul de model rămâne utilizabil.', async () => {
    const { run, workspace, worker, overview } = await startSimulatedMission(app, code, workerTitle)
    const { id } = workspace
    const report = () => readCoordinatorMissionRows(app, workspace)
    const workerScope = { ...workspace, conversationId: worker.conversationId }

    await expect.poll(async () => (await overview())?.tasks?.[0]?.state,
      { timeout: 45_000, intervals: [250, 500, 1_000] }).toBe('done_not_verified')
    const finalView = (await overview())!
    expect(finalView.tasks).toHaveLength(1)
    expect(finalView.tasks![0]).toMatchObject({ assignmentId: worker.assignmentId,
      conversationId: worker.conversationId, state: 'done_not_verified', nativeError: null })

    const nativeRuns = await history(app, workerScope)
    expect(nativeRuns).toHaveLength(1)
    const workerRunId = nativeRuns[0]!.runId
    const native = await readRun(app, workerRunId)
    expect(native.state?.workspace?.id).toBe(id)
    expect(native.state?.workspace?.conversationId).toBe(worker.conversationId)
    expect(native.state?.status).toBe('finished')
    const calls = native.state?.toolCalls.filter(call => call.capabilityId === 'external_agent.run') ?? []
    expect(calls.map(call => call.status)).toEqual(['resolved'])
    const output = (calls[0]!.output as { assistantMessage?: unknown } | undefined)?.assistantMessage
    if (typeof output !== 'string') throw new Error('Rezultatul nativ nu conține mesajul complet al agentului.')
    const bytes = Buffer.byteLength(output, 'utf8')
    expect(bytes).toBe(outputBytes)
    const answerHash = sha256(output)
    expect(answerHash).toBe(sha256(prefix + 'x'.repeat(outputBytes - prefix.length)))

    const workerHeading = 'From ' + workerTitle + ' (' + worker.conversationId + '), run '
    const workerRows = async () => (await report()).filter(row => row.body.startsWith(workerHeading))
    await expect.poll(async () => (await workerRows()).length, { timeout: 20_000 }).toBe(1)
    const [row] = await workerRows()
    const header = workerHeading + workerRunId + ':\n\n'
    expect(row!.body.startsWith(header)).toBe(true)
    const [excerpt, note, ...extra] = row!.body.slice(header.length).split('\n')
    expect(Array.from(excerpt!).length).toBe(excerptChars)
    expect(excerpt!.startsWith(prefix)).toBe(true)
    expect(excerpt).toBe(output.slice(0, excerptChars))
    expect(note).toBe(shortenedNote)
    expect(extra).toEqual([])

    const result = app.page.getByTestId(ids.assistantMessage)
      .and(app.page.locator('[data-message-id="' + row!.id + '"]'))
      .getByTestId(ids.assistantBody)
    await expect(result).toBeVisible({ timeout: 15_000 })
    await expect(result).toContainText(prefix)
    const trigger = app.page.getByTestId(ids.modelTrigger).filter({ visible: true })
    const menu = app.page.getByTestId(ids.modelMenu).filter({ visible: true })
    await expect(trigger).toHaveCount(1)
    await trigger.click()
    await expect(menu).toBeVisible()
    await app.page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    await expect(result).toContainText(prefix)

    const turns = (await readMissionJournal(run, code)).filter(event => event.type === 'turn' && event.mode === 'long')
    expect(turns).toHaveLength(1)
    const file = await assertPlainPath(info.outputPath('mission-long-answer.json'))
    await fs.writeFile(file, JSON.stringify({ workerRunId, turns, nativeBytes: bytes, answerHash, coordinatorRowId: row!.id,
      excerptChars, marker: prefix, uiAction: 'model menu opened and closed' }, null, 2) + '\n', { flag: 'wx' })
    await info.attach('Răspunsul nativ și fragmentul din coordonator', { path: file, contentType: 'application/json' })
    return 'Rezultatul nativ are exact 1.048.576 de octeți, fragmentul din coordonator are 4.000 de caractere și meniul de model se deschide și se închide.'
  })
})
