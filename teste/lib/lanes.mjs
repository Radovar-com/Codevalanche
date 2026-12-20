import { relativeEvidencePath } from './report.mjs'
import { isSimulatedChaos, isSimulatedMission, selectPlaylistRows } from './playlist.mjs'

const usesSimulatedCli = id => isSimulatedMission(id) || isSimulatedChaos(id)

// Only known cases without a real Codex/Claude turn may leave lanes 1–2.
// New or unclassified cases stay in the two agent lanes.
const withoutRealAgent = new Set([
  3, 14, 15, 16, 17, 18, 19, 20, 21, 24, 25, 26, 31, 32, 34, 35, 36, 38,
  41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60,
  81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100,
  108, 110, 111, 121, 122, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132, 133,
  161, 162, 163, 164, 165, 166, 167, 168, 169, 170, 171, 172, 173, 174, 175, 176, 177,
  178, 179, 180, 181, 182, 183, 184, 187, 188, 189, 193, 194,
  206, 207, 208, 209, 211, 212, 213, 214, 215, 216, 217, 220, 223, 224, 303, 304, 305,
].map(number => 'T' + String(number).padStart(3, '0')))

export function playlistLane(value) {
  if (!/^[1-4]$/u.test(String(value))) throw new Error('Banda de test trebuie să fie între 1 și 4.')
  const number = Number(value)
  return { number, cdpPort: 49220 + number }
}

export function planPlaylistLanes(rows, set) {
  const selected = selectPlaylistRows(rows, set)
  if (!selected.length || new Set(selected.map(row => row.id)).size !== selected.length) throw new Error('Selecție de probe invalidă.')
  const lanes = [1, 2, 3, 4].map(number => ({ ...playlistLane(number), rows: [] }))
  function assign(candidates, row) {
    const least = candidates.reduce((a, b) => a.rows.length <= b.rows.length ? a : b)
    least.rows.push(row)
  }
  // The dedicated encrypted fixture is provisioned only in lane 1.
  const claudeFixtureCase = selected.find(row => row.id === 'T011')
  if (claudeFixtureCase) lanes[0].rows.push(claudeFixtureCase)
  for (const row of selected.filter(row => row !== claudeFixtureCase && !usesSimulatedCli(row.id) && !withoutRealAgent.has(row.id))) {
    assign(lanes.slice(0, 2), row)
  }
  for (const row of selected.filter(row => usesSimulatedCli(row.id))) assign(lanes.slice(2), row)
  for (const row of selected.filter(row => withoutRealAgent.has(row.id))) assign(lanes, row)
  for (const lane of lanes) {
    const ids = new Set(lane.rows.map(row => row.id))
    lane.rows = selected.filter(row => ids.has(row.id))
  }
  return lanes
}

export function selectedLaneRows(rows, run) {
  if (run.set === 'Calitate-Haos' && ![3, 4].includes(run.lane?.number)) {
    throw new Error('Setul Calitate-Haos cere banda QA 3 sau 4.')
  }
  return run.partition ? planPlaylistLanes(rows, run.set)[run.lane.number - 1].rows : selectPlaylistRows(rows, run.set)
}

const guestOnlyBaseline = new Set(['T003', 'T011', 'T014', 'T015', 'T182'])

export function needsBaselineCli(testId, lane) {
  if (isSimulatedChaos(testId) && (lane === '3' || lane === '4')) return false
  return !lane || !guestOnlyBaseline.has(testId)
}

export function missionScenarioForTest(testId, lane) {
  if (!isSimulatedMission(testId)) return undefined
  if (lane !== '3' && lane !== '4') throw new Error('Proba Misiuni cu CLI simulat cere banda QA 3 sau 4.')
  return testId
}

export function chaosScenarioForTest(testId, lane, set) {
  if (!isSimulatedChaos(testId) && set !== 'Calitate-Haos') return undefined
  if (!isSimulatedChaos(testId) || set !== 'Calitate-Haos' || (lane !== '3' && lane !== '4')) {
    throw new Error('Proba Haos cere setul Calitate-Haos și banda QA 3 sau 4.')
  }
  return testId
}

export function runPlaylistLanes(plan, runLane) {
  return Promise.all(plan.map(async lane => lane.rows.length ? runLane(lane) : null))
}

export function mergeLaneResults(plan, reports) {
  return plan.flatMap((lane, index) => {
    const seen = new Set()
    const expected = new Set(lane.rows.map(row => row.id))
    return (reports[index]?.tests ?? []).map(row => {
      if (!expected.has(row.id) || seen.has(row.id)) throw new Error('Rezultate duplicate sau atribuite altei benzi.')
      seen.add(row.id)
      return { ...row, evidence: (row.evidence ?? []).map(item => ({
        ...item, path: 'banda-' + lane.number + '/' + relativeEvidencePath(item.path),
      })) }
    })
  })
}

export function hasLaneExecutableEvidence(report, sha256) {
  const app = report.tools?.installedApp
  if (app) return app.sha256 === sha256
  return !report.tests.some(row => row.status === 'passed' && row.id !== 'T036' && row.id !== 'T303')
}
