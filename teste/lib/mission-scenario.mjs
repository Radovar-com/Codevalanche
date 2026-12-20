import fs from 'node:fs/promises'
import path from 'node:path'
import { assertPlainPath } from './report-files.mjs'
import { isSimulatedChaos, isSimulatedMission } from './playlist.mjs'

const scenarioSchema = 'CODEVALANCHE_PLAYLIST_MISSION_CLI_SCENARIO_V1'
const journalSchema = 'CODEVALANCHE_PLAYLIST_MISSION_CLI_JOURNAL_V1'

export function missionScenarioDirectory(run, scenario) {
  const admitted = isSimulatedMission(scenario) || (run.set === 'Calitate-Haos' && isSimulatedChaos(scenario))
  if (!admitted || !/^[A-Za-z0-9_-]{1,80}$/u.test(run.runId)
      || !path.isAbsolute(run.profileRoot) || !/^creator-desktop-test-[34]$/u.test(path.basename(run.profileRoot))) {
    throw new Error('Scenariul simulat cere o identitate și un profil QA deținut.')
  }
  return path.join(run.profileRoot, 'control', 'missions-cli', run.runId, scenario)
}

export async function stageMissionScenario(run, scenario) {
  const directory = await assertPlainPath(missionScenarioDirectory(run, scenario))
  const file = await assertPlainPath(path.join(directory, 'scenario.json'))
  const chaos = isSimulatedChaos(scenario)
  const fixtureDirectory = chaos ? 'haos' : 'missions-level2'
  const { schemaVersion, ...fixture } = JSON.parse(await fs.readFile(
    new URL('../date/' + fixtureDirectory + '/' + scenario + '.json', import.meta.url), 'utf8'))
  if (schemaVersion !== 1 || !Object.keys(fixture).every(name => ['mode', 'rules', 'workers'].includes(name))) {
    throw new Error('Versiunea datelor pentru Misiuni nu este recunoscută.')
  }
  // A wake can include the original owner prompt in its context. The fake
  // coordinator must report the wake instead of repeating its delegation.
  const rules = chaos ? (fixture.rules ?? []) : [
    { contains: 'This message is from the app, not the owner.', mode: 'normal' }, ...(fixture.rules ?? []),
  ]
  const serialized = JSON.stringify({ ...fixture, rules, schema: scenarioSchema, runId: run.runId, scenarioId: scenario })
  if (Buffer.byteLength(serialized) > 16 * 1024) throw new Error('Datele Misiunii depășesc limita de probă.')
  await fs.mkdir(directory, { recursive: true })
  await assertPlainPath(file)
  await fs.writeFile(file, serialized + '\n', { flag: 'wx' })
  return directory
}

export async function readMissionJournal(run, scenario) {
  const directory = await assertPlainPath(missionScenarioDirectory(run, scenario))
  const events = []
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const match = /^mission-cli-([1-9]\d*)\.jsonl$/u.exec(entry.name)
    if (!match) continue
    if (!entry.isFile()) throw new Error('Jurnalul CLI-ului simulat nu este un fișier obișnuit.')
    const file = await assertPlainPath(path.join(directory, entry.name))
    const stat = await fs.stat(file)
    if (stat.size > 256 * 1024) throw new Error('Jurnalul CLI-ului simulat este prea mare.')
    // A concurrent writer may not have finished the last line when polled.
    const lines = (await fs.readFile(file, 'utf8')).split('\n').slice(0, -1)
    for (const [index, line] of lines.entries()) {
      const row = JSON.parse(line)
      if (row.schema !== journalSchema || row.runId !== run.runId || row.scenarioId !== scenario
          || row.pid !== Number(match[1]) || row.seq !== index + 1 || !Number.isFinite(row.atMs)
          || !['turn', 'steer', 'exit'].includes(row.type)
          || (row.type !== 'exit' && (typeof row.turnId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(row.turnId)))
          || (row.type === 'exit' && !['eof', 'interrupt', 'crash', 'io_error'].includes(row.reason))) {
        throw new Error('Jurnalul CLI-ului simulat nu corespunde scenariului.')
      }
      events.push({ pid: row.pid, seq: row.seq, atMs: row.atMs, type: row.type,
        turnId: row.turnId, mode: row.mode, reason: row.reason, watchdogNudge: row.watchdogNudge === true })
    }
  }
  return events
}
