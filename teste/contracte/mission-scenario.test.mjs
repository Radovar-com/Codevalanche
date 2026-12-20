import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { missionScenarioDirectory, readMissionJournal, stageMissionScenario } from '../lib/mission-scenario.mjs'

test('fixture staging binds T401 to an owned lane and does not overwrite the input', async () => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'cv-mission-contract-'))
  const run = { runId: 'mission-contract', profileRoot: path.join(sandbox, 'creator-desktop-test-3') }
  const directory = await stageMissionScenario(run, 'T401')
  const config = JSON.parse(await fs.readFile(path.join(directory, 'scenario.json'), 'utf8'))
  assert.equal(directory, missionScenarioDirectory(run, 'T401'))
  assert.equal(config.schema, 'CODEVALANCHE_PLAYLIST_MISSION_CLI_SCENARIO_V1')
  assert.equal(config.runId, run.runId)
  assert.equal(config.scenarioId, 'T401')
  assert.equal(config.workers.length, 1)
  assert.deepEqual(config.rules[0], { contains: 'This message is from the app, not the owner.', mode: 'normal' })
  await assert.rejects(stageMissionScenario(run, 'T401'), { code: 'EEXIST' })
  await assert.rejects(stageMissionScenario({ ...run, profileRoot: path.join(sandbox, 'creator-desktop-test-1') }, 'T401'))
  await assert.rejects(stageMissionScenario({ ...run, runId: '../escape' }, 'T401'))
})

test('the journal reader binds rows to the scenario and PID and waits for a complete line', async () => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'cv-mission-contract-'))
  const run = { runId: 'mission-contract', profileRoot: path.join(sandbox, 'creator-desktop-test-4') }
  const directory = await stageMissionScenario(run, 'T401')
  const file = path.join(directory, 'mission-cli-321.jsonl')
  const row = { schema: 'CODEVALANCHE_PLAYLIST_MISSION_CLI_JOURNAL_V1', runId: run.runId,
    scenarioId: 'T401', pid: 321, seq: 1, atMs: 100, type: 'turn', turnId: 't1', mode: 'silent' }
  await fs.writeFile(file, JSON.stringify(row))
  assert.deepEqual(await readMissionJournal(run, 'T401'), [])
  await fs.appendFile(file, '\n')
  assert.deepEqual((await readMissionJournal(run, 'T401')).map(event => event.turnId), ['t1'])
  await fs.appendFile(file, JSON.stringify({ ...row, pid: 322, seq: 2 }) + '\n')
  await assert.rejects(readMissionJournal(run, 'T401'), /nu corespunde/u)
})
