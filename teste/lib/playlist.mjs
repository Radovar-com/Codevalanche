import path from 'node:path'

export function parsePlaylist(markdown) {
  const rows = []
  const seen = new Set()
  for (const raw of markdown.split(/\r?\n/u)) {
    if (!raw.trim().startsWith('|')) continue
    const cells = raw.trim().slice(1).replace(/\|$/u, '').split(/(?<!\\)\|/u).map(cell => cell.trim().replace(/\\\|/gu, '|'))
    if (cells[0] === 'Cod' || cells.every(cell => /^:?-+:?$/u.test(cell))) continue
    const [id, priority, action, expected] = cells
    if (cells.length !== 4 || !/^T(?!000$)\d{3,}$/u.test(id ?? '')) throw new Error('Cod sau rând de playlist invalid.')
    if (seen.has(id)) throw new Error(`Cod duplicat în playlist: ${id}.`)
    if (!['P1', 'P2', 'P3'].includes(priority)) throw new Error(`Test cu prioritate invalidă: ${id}.`)
    if (!action || !expected) throw new Error(`Lipsește acțiunea sau rezultatul așteptat: ${id}.`)
    seen.add(id)
    rows.push({ id, priority, action, expected })
  }
  if (rows.length === 0) throw new Error('Playlistul nu conține teste.')
  return rows
}

export const isPlaylistSet = set => ['P1', 'Tot', 'Misiuni', 'Calitate-Haos'].includes(set)
export const isSimulatedMission = id => /^T(?:40[1-9]|41[0-9]|420)$/u.test(id ?? '')
export const isSimulatedChaos = id => id === 'T801' || id === 'T802' || id === 'T803'

export function selectPlaylistRows(rows, set) {
  if (!isPlaylistSet(set)) throw new Error('Setul de teste este invalid.')
  // The simulated CLI is admitted only by the dedicated sets on QA lanes 3 and 4.
  if (set === 'Calitate-Haos') return rows.filter(row => isSimulatedChaos(row.id))
  if (set === 'Tot') return rows.filter(row => !isSimulatedMission(row.id) && !isSimulatedChaos(row.id))
  if (set === 'Misiuni') return rows.filter(row => isSimulatedMission(row.id))
  return rows.filter(row => row.priority === 'P1' && !isSimulatedChaos(row.id))
}

export function summarizeResults(rows, results, set) {
  const selected = selectPlaylistRows(rows, set)
  const mapped = new Map()
  let invalid = false
  for (const result of results) {
    if (mapped.has(result.id) || !selected.some(row => row.id === result.id)) invalid = true
    mapped.set(result.id, result)
  }
  const tests = selected.map(row => ({ ...row, ...(mapped.get(row.id) ?? { status: 'missing' }) }))
  const passed = tests.filter(row => row.status === 'passed').length
  const total = tests.length
  const awaitingData = tests.filter(row => row.status === 'awaiting-data').length
  const skipped = tests.filter(row => row.status === 'skipped').length
  const missing = tests.filter(row => row.status === 'missing').length
  const failed = tests.filter(row => !['passed', 'awaiting-data', 'skipped', 'missing'].includes(row.status)).length
  const complete = total > 0 && passed === total && !invalid
  return { total, passed, failed, awaitingData, skipped, missing, complete, tests, exitCode: complete ? 0 : 1, invalid }
}

export function resolveTestProfile(appData, lane) {
  if (typeof appData !== 'string' || !/^[a-z]:[\\/]/iu.test(appData) || appData.includes('\0')) throw new Error('Rădăcină de profil invalidă.')
  const base = path.win32.resolve(appData)
  if (base.split(/[\\/]/u).some(part => /^(creator-desktop|creator-desktop-test(?:-[1-4])?|codevalanchedesktop|codevalanche desktop)$/iu.test(part))) {
    throw new Error('Rădăcina de profil nu poate fi un profil al aplicației.')
  }
  if (lane !== undefined && !/^[1-4]$/u.test(String(lane))) throw new Error('Bandă de profil invalidă.')
  return path.win32.join(base, lane === undefined ? 'creator-desktop-test' : 'creator-desktop-test-' + lane)
}

export function resolveRunTestProfile(env = process.env) {
  return resolveTestProfile(env.APPDATA ?? '', env.PLAYLIST_LANE || undefined)
}

export function isTestProfileName(name) {
  return /^creator-desktop-test(?:-[1-4])?$/u.test(name)
}
