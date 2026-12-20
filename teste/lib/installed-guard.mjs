import path from 'node:path'

export const TEST_MODE_CAPABILITY = 'CODEVALANCHE_PLAYLIST_TEST_MODE_V1'
export const FOUR_LANES_CAPABILITY = 'CODEVALANCHE_PLAYLIST_FOUR_LANES_V1'
export const MISSION_CLI_CAPABILITY = 'CODEVALANCHE_PLAYLIST_MISSION_CLI_V1'

const profileIoReceipt = /^playlist_profile_io phase=(read_dir|read_dir_entry|entry_metadata|create_control|create_profile) kind=([A-Z][A-Za-z0-9]{0,39}) raw_os_error=(-?(?:0|[1-9][0-9]{0,9})) path_class=(profile_root|profile_descendant|webview|control)\r?\n/gmu

export function describePlaylistStartupRefusal({ code, signal, refusal, stderrTail }) {
  let diagnostic = ''
  if (refusal === 'playlist_profile_unavailable') {
    // Rebuild only complete, bounded receipts. The surrounding stderr can
    // contain native paths or messages and is never part of this error.
    for (const [, phase, kind, raw, pathClass] of stderrTail.slice(-4096).matchAll(profileIoReceipt)) {
      const rawOsError = Number(raw)
      if (rawOsError < -2147483648 || rawOsError > 2147483647) continue
      diagnostic = `, diagnostic=playlist_profile_io phase=${phase} kind=${kind} raw_os_error=${rawOsError} path_class=${pathClass}`
    }
  }
  return `Instanța nu a confirmat profilul separat înainte de conectare (exit=${code}, semnal=${signal}, refuz=${refusal}${diagnostic}).`
}

export function assertCleanExit({ code, signal }) {
  if (code !== 0 || signal !== null) throw new Error('Aplicația de test s-a oprit anormal; acesta nu este un Close reușit.')
}

export function assertTestInstallReceipt(exe,sha256,receipt) {
  if(!receipt || receipt.schema!=='codevalanche-playlist-test-install@1' || receipt.installed!==true || receipt.installIdentity!=='rehearsal'
      || typeof receipt.exe!=='string' || path.win32.resolve(receipt.exe).toLowerCase()!==path.win32.resolve(exe).toLowerCase()
      || receipt.sha256!==sha256 || !/^[a-f0-9]{64}$/u.test(receipt.installerSha256??'')) {
    throw new Error('Dovada instalării separate nu corespunde acestui executabil.')
  }
}

export function assertInstalledExecutable(exe, bytes, installedRoots) {
  const candidate = path.win32.resolve(exe).toLowerCase()
  if (!/^[a-z]:\\/u.test(candidate) || path.win32.basename(candidate) !== 'codevalanche.exe'
      || !installedRoots.filter(Boolean).some(root => candidate.startsWith(path.win32.resolve(root).toLowerCase().replace(/\\$/u, '') + '\\'))) {
    throw new Error('Robotul cere executabilul instalat, nu un fișier din sursă sau din target.')
  }
  if (!bytes.includes(Buffer.from(TEST_MODE_CAPABILITY))) {
    throw new Error('Executabilul instalat nu conține modul de test separat. Nu a fost lansat.')
  }
}

export function assertOwnedPulse(pulse, identity, document) {
  if (!pulse || pulse.schema !== TEST_MODE_CAPABILITY || pulse.testMode !== true || pulse.profile !== (identity.profile ?? 'creator-desktop-test')
      || pulse.pid !== identity.pid || pulse.runId !== identity.runId) {
    throw new Error('Conexiunea nu corespunde cu instanța de test deținută. Robotul refuză accesul la interfață.')
  }
  if (Object.hasOwn(identity, 'missionScenario') || Object.hasOwn(identity, 'chaosScenario')) {
    const mission = identity.missionScenario ?? null
    const chaos = identity.chaosScenario ?? null
    if ((pulse.missionScenario ?? null) !== mission || (pulse.chaosScenario ?? null) !== chaos
        || (pulse.missionCliIdentity ?? null) !== ((mission || chaos) ? MISSION_CLI_CAPABILITY : null)) {
      throw new Error('Instanța QA nu a confirmat identitatea scenariului cu CLI simulat.')
    }
  }
  if (document) {
    let url
    try { url = new URL(document.url) } catch { /* Refused below. */ }
    if (!url || url.protocol !== 'http:' || !/^127(?:\.[0-9]{1,3}){3}$/.test(url.hostname)
        || !/^\/studio\/?$/.test(url.pathname) || !['interactive', 'complete'].includes(document.readyState)) {
      throw new Error('Robotul așteaptă documentul Studio încărcat, după ecranul provizoriu.')
    }
  }
}
