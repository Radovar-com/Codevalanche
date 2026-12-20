// Creating an installer never proves that its installed EXE passed P1.
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolveTestProfile } from '../teste/lib/playlist.mjs'
import { assertInstalledExecutable } from '../teste/lib/installed-guard.mjs'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
const oid = value => typeof value === 'string' && /^[a-f0-9]{40}$/u.test(value)
const canonical = value => JSON.stringify(value, (_key, v) => v && !Array.isArray(v) && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
const refuse = reason => { throw new Error(`playlist_gate_${reason}`) }
const pending = (reason, status = 'pending') => ({ accepted: false, complete: false, status, reason, exitCode: 1 })
const p1Ids = Array.from({ length: 15 }, (_, i) => `T${String(i + 1).padStart(3, '0')}`)
const winPath = value => typeof value === 'string' ? path.win32.resolve(value).toLowerCase() : ''
const samePath = (a, b) => !!a && !!b && winPath(a) === winPath(b)
const installedPath = (exe, roots) => typeof exe === 'string' && /^[a-z]:[\\/]/iu.test(exe)
  && path.win32.basename(exe).toLowerCase() === 'codevalanche.exe'
  && roots.filter(Boolean).some(root => winPath(exe).startsWith(winPath(root).replace(/\\$/u, '') + '\\'))

export function resolvePlaylistBuildProfile({ env = process.env, repoRoot, settings } = {}) {
  // Synthetic environments opt in to an explicit fixture repo/settings; they
  // must never borrow this checkout's real, ignored machine-local pointer.
  if (settings === undefined && (env === process.env || repoRoot !== undefined)) {
    const ownerRoot = repoRoot ?? fileURLToPath(new URL('..', import.meta.url))
    try {
      settings = JSON.parse(fs.readFileSync(assertPlain(path.join(ownerRoot, 'teste', 'local-settings.json')), 'utf8'))
      if (settings === null) refuse('profile_pointer_invalid')
    }
    catch (error) { if (error.code !== 'ENOENT') refuse('profile_pointer_invalid') }
  }
  if (settings !== undefined && settings !== null && (settings.schema !== 1 || typeof settings.profileRoot !== 'string'
      || Object.keys(settings).sort().join('|') !== 'profileRoot|schema')) refuse('profile_pointer_invalid')
  const selected = settings?.profileRoot ?? resolveTestProfile(env.APPDATA ?? '')
  const validate = candidate => {
    if (typeof env.USERPROFILE !== 'string' || !/^[a-z]:[\\/]/iu.test(env.USERPROFILE)
        || typeof candidate !== 'string' || !/^[a-z]:[\\/]/iu.test(candidate) || /[\u0000-\u001f]/u.test(candidate)
        || candidate.split(/[\\/]/u).some(part => part === '.' || part === '..' || /[. ]$/u.test(part))) refuse('profile_root_invalid')
    const normalized = path.win32.resolve(candidate)
    const allowed = path.win32.join(env.USERPROFILE, 'AppData').toLowerCase() + '\\'
    const parts = normalized.split(/[\\/]/u)
    if (!normalized.toLowerCase().startsWith(allowed) || parts.at(-1).toLowerCase() !== 'creator-desktop-test'
        || parts.slice(0, -1).some(part => /^(creator-desktop|creator-desktop-test|codevalanche|codevalanchedesktop|codevalanche desktop)$/iu.test(part))) refuse('profile_root_invalid')
    return assertPlain(normalized)
  }
  const logical = validate(selected)
  // MSIX virtualization is not a symlink: the JS realpath implementation can
  // retain its logical name. Resolve the nearest existing prefix with native.
  let current = logical
  const suffix = []
  while (true) {
    try { return validate(path.join(fs.realpathSync.native(assertPlain(current)), ...suffix)) }
    catch (error) {
      if (error.code !== 'ENOENT') throw error
      const parent = path.dirname(current)
      if (parent === current) throw error
      suffix.unshift(path.basename(current)); current = parent
    }
  }
}

export function resolvePlaylistBuildDistDirectory({ repoRoot, env = process.env, settings }) {
  return env.CODEVALANCHE_PLAYLIST_BUILD === '1'
    ? assertPlain(path.join(resolvePlaylistBuildProfile({ repoRoot, env, settings }), 'build', 'dist'))
    : path.join(repoRoot, 'dist-tauri')
}

export function createCandidateBinding({ inventory, buildReceipt, inventorySha256, installerSha256, installerSize }) {
  const post = inventory?.nativePayload?.byteClasses?.post_bundle
  const files = post?.files?.filter(row => row.path === 'Codevalanche.exe') ?? []
  const entry = files[0]
  if (inventory?.schemaVersion !== 2 || buildReceipt?.schema !== 'codevalanche.desktop.tauri-build-receipt@1'
      || !oid(inventory.sourceCommit) || buildReceipt.commit !== inventory.sourceCommit
      || !sha(inventory.buildReceipt?.identitySha256) || post?.sourceCommit !== inventory.sourceCommit
      || post.buildReceiptIdentity !== inventory.buildReceipt.identitySha256 || files.length !== 1 || !sha(entry?.sha256)
      || !Number.isSafeInteger(entry.size) || entry.size <= 0 || !sha(inventorySha256) || !sha(installerSha256)
      || inventory.installer?.sha256 !== installerSha256 || inventory.installer.size !== installerSize
      || buildReceipt.installer?.sizeBytes !== installerSize || !Number.isSafeInteger(installerSize) || installerSize <= 0
      || typeof inventory.installer.fileName !== 'string' || path.win32.basename(inventory.installer.fileName) !== inventory.installer.fileName
      || !/^Codevalanche-Desktop-Setup-.+\.exe$/u.test(inventory.installer.fileName)
      || inventory.installer.fileName !== buildReceipt.installer.fileName
      || buildReceipt.releaseBindable !== true || buildReceipt.rehearsal !== false
      || buildReceipt.sourceIdentity?.git?.commit !== inventory.sourceCommit
      || buildReceipt.sourceIdentity.git.dirty !== false || buildReceipt.sourceIdentity.releaseBindable !== true) refuse('candidate_binding_invalid')
  const binding = { sourceCommit: inventory.sourceCommit, buildReceiptIdentitySha256: inventory.buildReceipt.identitySha256,
    inventorySha256, installerSha256, installerSize, installerFileName: inventory.installer.fileName,
    exeSha256: entry.sha256, exeSize: entry.size, byteClass: 'post_bundle', version: buildReceipt.version }
  return { schema: 'CODEVALANCHE_PLAYLIST_CANDIDATE_V1', id: sha256(canonical(binding)), binding,
    status: 'candidate', installed: false, acceptance: pending('P1_NOT_RUN_ON_INSTALLED_EXE') }
}

export function assessPlaylistAcceptance({ candidate, report, installed, installation, installedRoots = [], now = Date.now() }) {
  if (!candidate?.binding || candidate.schema !== 'CODEVALANCHE_PLAYLIST_CANDIDATE_V1'
      || candidate.id !== sha256(canonical(candidate.binding)) || candidate.binding.byteClass !== 'post_bundle') return pending('candidate_invalid')
  const binding = candidate.binding
  if (!report || report.schema !== 'CODEVALANCHE_PLAYLIST_REPORT_V1' || report.set !== 'P1') return pending('P1_report_missing')
  const app = report.tools?.installedApp
  if (!app || app.observed !== true || app.runId !== report.runId || !/^[a-z0-9_-]{1,80}$/iu.test(report.runId ?? '')
      || !Number.isSafeInteger(app.pid) || app.pid <= 0 || !installedPath(installed?.exe, installedRoots)
      || !samePath(app.exe, installed.exe) || app.sha256 !== binding.exeSha256 || installed.sha256 !== binding.exeSha256) return pending('installed_exe_not_observed')
  const start = Date.parse(report.startedAt), end = Date.parse(report.finishedAt)
  const installStart = Date.parse(installation?.startedAt), installEnd = Date.parse(installation?.finishedAt)
  if (installation?.schema !== 'CODEVALANCHE_PLAYLIST_INSTALLATION_V1' || installation.candidateId !== candidate.id
      || installation.sourceCommit !== binding.sourceCommit || installation.installerSha256 !== binding.installerSha256
      || installation.exeSha256 !== binding.exeSha256 || !samePath(installation.exe, installed.exe) || installation.exitCode !== 0
      || ![start, end, installStart, installEnd, now].every(Number.isFinite) || installEnd < installStart
      || start < installEnd || end < start || end > now + 1000) return pending('installation_binding_or_order_invalid')
  const tests = report.tests
  if (!Array.isArray(tests) || tests.length !== p1Ids.length || new Set(tests.map(row => row.id)).size !== 15
      || tests.some(row => !p1Ids.includes(row.id) || row.priority !== 'P1')) return pending('P1_roster_incomplete')
  if (tests.some(row => ['T002', 'T011'].includes(row.id) && row.status === 'awaiting-data')) return pending('P1_requires_dedicated_data', 'awaiting-data')
  if (tests.some(row => row.status !== 'passed') || report.runnerStatus !== 'finished' || report.complete !== true
      || report.exitCode !== 0 || report.invalid !== false || report.total !== 15 || report.passed !== 15
      || ['failed', 'awaitingData', 'skipped', 'missing'].some(key => report[key] !== 0)) return pending('P1_not_complete', 'not-accepted')
  return { accepted: true, complete: true, status: 'accepted', reason: 'INSTALLED_P1_PASSED', exitCode: 0 }
}

function assertPlain(candidate) {
  let current = path.resolve(candidate)
  while (true) {
    try {
      const info = fs.lstatSync(current)
      if (info.isSymbolicLink() || info.isFile() && info.nlink > 1) refuse('path_link_refused')
    } catch (error) { if (error.code !== 'ENOENT') throw error }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return path.resolve(candidate)
}

function controlDirectory({ env = process.env, fixtureName, repoRoot, settings } = {}) {
  const root = resolvePlaylistBuildProfile({ env, repoRoot, settings })
  if (fixtureName !== undefined && !/^build-gate-[a-f0-9-]{36}$/u.test(fixtureName)) refuse('fixture_path_invalid')
  return assertPlain(path.join(root, 'control', ...(fixtureName === undefined ? [] : ['contracts', fixtureName])))
}

// When the OS created a process, in ms since the epoch. null: no such process.
// undefined: this machine cannot tell (the caller then stays on the safe side).
export function processCreatedAt(pid, { platform = process.platform } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined
  if (platform === 'win32') {
    // CIM answers for every process, including elevated ones Get-Process refuses.
    const script = `$p=Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if($p){([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds()}else{'none'}`
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 30000 })
    const out = result.status === 0 ? String(result.stdout).trim() : ''
    return out === 'none' ? null : /^\d{1,15}$/u.test(out) ? Number(out) : undefined
  }
  if (platform === 'linux') {
    let stat
    try { stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8') } catch (error) { return error.code === 'ENOENT' ? null : undefined }
    const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19])
    const boot = Number(/^btime (\d+)$/mu.exec(fs.readFileSync('/proc/stat', 'utf8'))?.[1])
    const hz = Number(spawnSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).stdout) || 100
    return Number.isFinite(ticks) && Number.isFinite(boot) ? boot * 1000 + ticks * 1000 / hz : undefined
  }
  return undefined
}

// A PID alone does not name a build: Windows hands a finished build's PID to
// the next process quickly, so a stale "active" line used to look live
// (11 and 17 Nov). The owner is alive only while a process with that PID
// exists AND was created before the lease began; a reused PID is younger.
const CREATED_SLACK_MS = 2000
export function leaseOwnerAlive(record, { createdAt = processCreatedAt } = {}) {
  const pid = record?.pid
  if (!Number.isSafeInteger(pid) || pid <= 0) return true
  try { process.kill(pid, 0) } catch (error) { if (error.code === 'ESRCH') return false }
  const created = createdAt(pid), started = Date.parse(record.startedAt)
  if (created === null) return false
  if (!Number.isFinite(created) || !Number.isFinite(started)) return true
  return created <= started + CREATED_SLACK_MS
}

// A build stopped abruptly (Ctrl+C, closed window, crash) never reaches its
// release, so its build.lease folder stays and every later build refused with
// build_busy. Reclaim it only when its recorded owner is provably gone; an
// unreadable owner or an owner whose state is unknown stays busy. Nothing is
// deleted: the folder is renamed aside (build.lease.abandoned-...), which also
// lets only one of two racing builds win it.
export function reclaimAbandonedLease(marker, { alive = leaseOwnerAlive } = {}) {
  marker = assertPlain(marker)
  const ownerOf = folder => {
    try {
      const recorded = JSON.parse(fs.readFileSync(assertPlain(path.join(folder, 'owner.json')), 'utf8'))
      return recorded?.schema === 'CODEVALANCHE_PLAYLIST_BUILD_LEASE_V1' && typeof recorded.token === 'string' ? recorded : null
    } catch { return null }
  }
  const stale = ownerOf(marker)
  if (!stale || alive(stale)) return false
  const aside = assertPlain(`${marker}.abandoned-${new Date().toISOString().replace(/[:.]/gu, '-')}-${randomUUID().slice(0, 8)}`)
  try { fs.renameSync(marker, aside) } catch (error) { if (error.code === 'ENOENT') return true; return false }
  // Another build may have reclaimed and re-taken the lease between our read
  // and our rename: then this is ITS live lease, so put it back untouched.
  if (ownerOf(aside)?.token === stale.token) return true
  try { fs.renameSync(aside, marker) } catch { /* Its owner sees lease_owner_changed at release. */ }
  return false
}

export function acquireBuildLease(options = {}) {
  const control = controlDirectory(options)
  fs.mkdirSync(control, { recursive: true })
  const marker = assertPlain(path.join(control, 'build.lease'))
  const ownerPath = path.join(marker, 'owner.json')
  const lockPath = assertPlain(path.join(control, 'execution.lock'))
  const owner = { schema: 'CODEVALANCHE_PLAYLIST_BUILD_LEASE_V1', pid: process.pid, token: randomUUID(), startedAt: new Date().toISOString() }
  const takeMarker = () => { try { fs.mkdirSync(marker); return true } catch (error) { if (error.code === 'EEXIST') return false; throw error } }
  if (!takeMarker() && !(reclaimAbandonedLease(marker) && takeMarker())) refuse('build_busy')
  let fd = null, released = false
  const removeMarker = () => {
    assertPlain(marker); assertPlain(ownerPath)
    const recorded = JSON.parse(fs.readFileSync(ownerPath, 'utf8'))
    if (recorded.token !== owner.token || recorded.pid !== owner.pid) refuse('lease_owner_changed')
    fs.unlinkSync(ownerPath)
    fs.rmdirSync(marker) // This exact, owned, empty directory; never recursive.
  }
  const record = active => {
    fs.writeSync(fd, JSON.stringify({ ...owner, active }) + '\n')
  }
  try {
    fs.writeFileSync(ownerPath, JSON.stringify(owner), { flag: 'wx', mode: 0o600 })
    // libuv's Windows handle respects .NET FileShare.None held by the runner.
    // Keep this descriptor open throughout the build, including exit cleanup.
    fd = fs.openSync(lockPath, 'a+')
    const size = fs.fstatSync(fd).size
    const tail = Buffer.alloc(Math.min(size, 4096))
    fs.readSync(fd, tail, 0, tail.length, Math.max(0, size - tail.length))
    let previous
    try { previous = JSON.parse(tail.toString('utf8').trim().split('\n').at(-1)) } catch { /* A new runner lock has no build metadata. */ }
    if (previous?.schema === owner.schema && previous.active === true && leaseOwnerAlive(previous)) refuse('build_busy')
    record(true)
  } catch (error) {
    if (fd !== null) fs.closeSync(fd)
    removeMarker()
    if (['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) refuse('execution_busy')
    throw error
  }
  return {
    lockPath, get fd() { return fd },
    yieldToPlaylist() { if (fd !== null) { fs.closeSync(fd); fd = null } },
    release({ processExiting = false } = {}) {
      if (released) return
      if (!processExiting && fd !== null) { record(false); fs.closeSync(fd); fd = null }
      // During exit the OS closes fd AFTER every exit listener. The active
      // record (PID + lease start) also excludes another build after this
      // sentinel is removed, and stops counting once this process is gone.
      removeMarker()
      released = true
    },
  }
}

const jsonFile = file => JSON.parse(fs.readFileSync(assertPlain(file), 'utf8'))
const installedRoots = env => [env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs'), env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean)
function writeJson(file, value) {
  const target = assertPlain(file)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const temporary = assertPlain(`${target}.${randomUUID()}.tmp`)
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  assertPlain(target)
  fs.renameSync(temporary, target)
}
function measuredFile(file, { collect = false } = {}) {
  const target = assertPlain(file), fd = fs.openSync(target, 'r')
  try {
    const before = fs.fstatSync(fd, { bigint: true }), hash = createHash('sha256'), blocks = []
    if (!before.isFile()) refuse('not_regular_file')
    const buffer = Buffer.alloc(1024 * 1024)
    let size = 0
    for (let n; (n = fs.readSync(fd, buffer, 0, buffer.length, null)) !== 0;) {
      hash.update(buffer.subarray(0, n)); size += n
      if (collect) blocks.push(Buffer.from(buffer.subarray(0, n)))
    }
    const after = fs.fstatSync(fd, { bigint: true })
    if (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(key => before[key] !== after[key]) || BigInt(size) !== after.size) refuse('file_changed')
    return { sha256: hash.digest('hex'), size, ...(collect ? { bytes: Buffer.concat(blocks) } : {}) }
  } finally { fs.closeSync(fd) }
}
function loadCandidate(distDir) {
  distDir = assertPlain(distDir)
  const receiptPath = path.join(distDir, 'codevalanche-desktop-tauri-build-receipt.json')
  const inventoryPath = path.join(distDir, 'codevalanche-desktop-package-inventory.json')
  const buildReceipt = jsonFile(receiptPath), inventoryBytes = fs.readFileSync(assertPlain(inventoryPath))
  const inventory = JSON.parse(inventoryBytes)
  const fileName = inventory.installer?.fileName
  if (typeof fileName !== 'string' || path.win32.basename(fileName) !== fileName || /[\\/:\u0000-\u001f]/u.test(fileName)) refuse('installer_path_invalid')
  const installerPath = assertPlain(path.join(distDir, fileName)), measured = measuredFile(installerPath)
  const candidate = createCandidateBinding({ inventory, buildReceipt, inventorySha256: sha256(inventoryBytes), installerSha256: measured.sha256, installerSize: measured.size })
  return { candidate, buildReceipt, receiptPath, installerPath, distDir }
}
function measuredInstalled(exe, env) {
  if (!installedPath(exe, installedRoots(env))) refuse('installed_path_invalid')
  const actual = fs.realpathSync(assertPlain(exe)), measured = measuredFile(actual, { collect: true })
  assertInstalledExecutable(actual, measured.bytes, installedRoots(env))
  return { exe: actual, sha256: measured.sha256 }
}
function proofPath(candidate, env) {
  if (!sha(candidate.id)) refuse('candidate_id_invalid')
  return path.join(controlDirectory({ env }), 'acceptance', `${candidate.id}.json`)
}
function annotate(bundle, acceptance, installed = false) {
  const receipt = { ...bundle.candidate, status: installed ? acceptance.accepted ? 'installed-accepted' : 'installed-unaccepted' : 'candidate', installed, acceptance }
  writeJson(path.join(bundle.distDir, 'codevalanche-playlist-candidate.json'), receipt)
  writeJson(bundle.receiptPath, { ...bundle.buildReceipt, playlistAcceptance: {
    candidateId: bundle.candidate.id, status: receipt.status, installed, ...acceptance,
    candidateReceipt: 'codevalanche-playlist-candidate.json',
  } })
  return receipt
}

export function verifyInstalledP1Proof({ distDir, env = process.env } = {}) {
  const bundle = loadCandidate(distDir)
  let proof
  try { proof = jsonFile(proofPath(bundle.candidate, env)) } catch { return pending('P1_proof_missing') }
  if (proof.schema !== 'CODEVALANCHE_PLAYLIST_ACCEPTANCE_V1' || proof.candidateId !== bundle.candidate.id
      || canonical(proof.binding) !== canonical(bundle.candidate.binding) || proof.runnerExitCode !== 0) return pending('P1_proof_invalid')
  try {
    const reportBytes = fs.readFileSync(assertPlain(proof.report.path))
    if (sha256(reportBytes) !== proof.report.sha256) return pending('P1_report_changed')
    const report = JSON.parse(reportBytes), installed = measuredInstalled(report.tools?.installedApp?.exe, env)
    return assessPlaylistAcceptance({ candidate: bundle.candidate, report, installed, installation: proof.installation, installedRoots: installedRoots(env) })
  } catch { return pending('P1_proof_invalid') }
}

/** Build hook: no installation or app launch, including when --publish is set. */
export function finalizePlaylistBuild({ distDir, publish = false, env = process.env } = {}) {
  const receiptPath = path.join(distDir, 'codevalanche-desktop-tauri-build-receipt.json')
  const receipt = jsonFile(receiptPath)
  if (receipt.releaseBindable !== true) {
    const candidate = { schema: 'CODEVALANCHE_PLAYLIST_CANDIDATE_V1', id: null, binding: null, status: 'candidate', installed: false, acceptance: pending('build_not_release_bindable') }
    writeJson(path.join(distDir, 'codevalanche-playlist-candidate.json'), candidate)
    writeJson(receiptPath, { ...receipt, playlistAcceptance: candidate })
    if (publish) refuse('publication_requires_installed_P1')
    return candidate
  }
  const bundle = loadCandidate(distDir), acceptance = verifyInstalledP1Proof({ distDir, env })
  const result = annotate(bundle, acceptance, acceptance.accepted)
  if (publish && !acceptance.accepted) refuse('publication_requires_installed_P1')
  return result
}

/** Called only by the explicit install+P1 wrapper, never by the builder hook. */
export function installAndRunP1({ distDir, exe, reportDirectory, env = process.env } = {}) {
  const bundle = loadCandidate(distDir), roots = installedRoots(env)
  if (!installedPath(exe, roots)) refuse('installed_path_invalid')
  assertPlain(exe)
  const repoRoot = fileURLToPath(new URL('..', import.meta.url))
  if (!reportDirectory) {
    const stamp = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Helsinki', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date()).replace(' ', '_').replace(':', '')
    reportDirectory = path.join(path.dirname(repoRoot), '_teste', 'rapoarte', `${stamp}_${randomUUID().slice(0, 8)}`)
  }
  reportDirectory = assertPlain(reportDirectory)
  if (fs.existsSync(reportDirectory) && fs.readdirSync(reportDirectory).length) refuse('report_directory_not_empty')
  const lease = acquireBuildLease({ env })
  const proofFile = proofPath(bundle.candidate, env)
  const installation = { schema: 'CODEVALANCHE_PLAYLIST_INSTALLATION_V1', candidateId: bundle.candidate.id,
    sourceCommit: bundle.candidate.binding.sourceCommit, installerSha256: bundle.candidate.binding.installerSha256,
    startedAt: new Date().toISOString(), finishedAt: null, exitCode: null, exe, exeSha256: null }
  let runnerExitCode = null, reportBinding = null, acceptance = pending('installation_not_verified'), observedInstalled = false
  try {
    // Artifacts may have changed while we were waiting to acquire exclusion.
    if (loadCandidate(distDir).candidate.id !== bundle.candidate.id) refuse('candidate_changed_before_lease')
    // Invalidate any previous acceptance for this exact candidate before attempting installation.
    writeJson(proofFile, { schema: 'CODEVALANCHE_PLAYLIST_ACCEPTANCE_V1', candidateId: bundle.candidate.id, binding: bundle.candidate.binding, acceptance })
    annotate(bundle, acceptance)
    const installedResult = spawnSync(bundle.installerPath, ['/S'], { env, windowsHide: true, stdio: 'inherit' })
    installation.exitCode = installedResult.status
    installation.finishedAt = new Date().toISOString()
    if (installedResult.error || installedResult.status !== 0) refuse('installer_did_not_complete')
    const installed = measuredInstalled(exe, env)
    if (installed.sha256 !== bundle.candidate.binding.exeSha256) refuse('installed_post_bundle_hash_mismatch')
    installation.exe = installed.exe; installation.exeSha256 = installed.sha256; observedInstalled = true
    // Sentinel stays owned across installation and P1; release only the file
    // descriptor so run.ps1 can take its FileShare.None for the entire suite.
    lease.yieldToPlaylist()
    const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(repoRoot, 'teste', 'run.ps1'), '-Set', 'P1', '-Raport', reportDirectory, '-Exe', installed.exe], { env, windowsHide: true, stdio: 'inherit' })
    runnerExitCode = result.status
    const reportPath = path.join(reportDirectory, 'rezultat.json'), reportBytes = fs.readFileSync(assertPlain(reportPath))
    const report = JSON.parse(reportBytes)
    reportBinding = { path: reportPath, sha256: sha256(reportBytes) }
    acceptance = assessPlaylistAcceptance({ candidate: bundle.candidate, report, installed: measuredInstalled(installed.exe, env), installation, installedRoots: roots })
    if (result.error || result.status !== 0) acceptance = acceptance.status === 'awaiting-data' ? acceptance : pending('P1_runner_not_successful', 'not-accepted')
  } catch { acceptance = pending('installation_or_P1_incomplete') }
  finally {
    try {
      writeJson(proofFile, { schema: 'CODEVALANCHE_PLAYLIST_ACCEPTANCE_V1', candidateId: bundle.candidate.id, binding: bundle.candidate.binding,
        installation, runnerExitCode, report: reportBinding, acceptance, generatedAt: new Date().toISOString() })
      annotate(bundle, acceptance, observedInstalled)
    } finally { lease.release() }
  }
  return { ...acceptance, proofFile, reportDirectory }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [command, ...args] = process.argv.slice(2), options = {}
    for (let i = 0; i < args.length; i += 2) {
      if (!['--dist', '--exe', '--report'].includes(args[i]) || !args[i + 1] || Object.hasOwn(options, args[i])) refuse('invalid_arguments')
      options[args[i]] = args[i + 1]
    }
    if (!options['--dist'] || !path.isAbsolute(options['--dist'])) refuse('dist_required')
    const result = command === 'install-p1' ? installAndRunP1({ distDir: options['--dist'], exe: options['--exe'], reportDirectory: options['--report'] })
      : command === 'assert-delivery' ? verifyInstalledP1Proof({ distDir: options['--dist'] }) : refuse('invalid_command')
    console.log(result.accepted ? 'P1 complet pe EXE-ul instalat; candidatul este acceptat.' : result.status === 'awaiting-data' ? 'P1 așteaptă date dedicate. Candidatul nu este acceptat pentru livrare.' : 'Nu există dovadă P1 completă pentru EXE-ul instalat. Candidatul nu este acceptat pentru livrare.')
    if (result.proofFile) console.log(`Dovadă: ${result.proofFile}`)
    process.exitCode = result.exitCode
  } catch { console.error('Instalarea sau dovada P1 nu a putut fi verificată. Livrarea/publicarea este refuzată.'); process.exitCode = 1 }
}
