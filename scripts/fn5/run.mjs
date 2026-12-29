import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { recordRuntimeUnitArtifact } from './runtime-artifact.mjs'
import { rustVersion as pinnedRust } from '../rust-toolchain.mjs'

const root = fileURLToPath(new URL('../..', import.meta.url))
const testPattern = /\.test\.(?:mts|mjs|ts|js|tsx)$/u
const browserImports = /workspacePreviewBrowser|workspacePreviewProblems|workspaceBrowser[A-Z]|workspaceTrustedVisibleBrowserInput|codevalancheDesktopBrowser|BrowserConsentBanner|BrowserProblemsPanel|BrowserPanelModel|LocalBrowserReachability|NativeServerReachability|(?:browser-reachability|\/browser\/(?:consent|downloads|history|screenshot|studio-bootstrap))\b/u
const rustVersion = pinnedRust()

export function createBrowserTestEnvironment(directory, inherited = process.env) {
  const env = { ...inherited }
  const originalHome = inherited.USERPROFILE || inherited.HOME
  const originalPath = Object.entries(inherited).find(([key]) => key.toUpperCase() === 'PATH')?.[1] || ''
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'PATH' || key === 'NODE_TEST_CONTEXT'
      || key.startsWith('CODEVALANCHE_') || key.startsWith('PLAYWRIGHT_')
      || ['NODE_OPTIONS','CHROME_LOG_FILE','CHROME_USER_DATA_DIR'].includes(key)
      || /TOKEN|SECRET|PASSWORD|(?:^|_)KEY(?:$|_)|DATABASE_URL/iu.test(key)) delete env[key]
  }
  const temporary = path.join(directory, 'scratchpad', 'fn5', 'temp')
  const profile = path.join(temporary, `browser-lane-${process.pid}`)
  Object.assign(env, {
    PATH: path.dirname(process.execPath) + path.delimiter + originalPath,
    RUSTUP_TOOLCHAIN: rustVersion,
    TEMP: temporary, TMP: temporary, TMPDIR: temporary,
    HOME: path.join(profile, 'home'), USERPROFILE: path.join(profile, 'home'),
    APPDATA: path.join(profile, 'roaming'), LOCALAPPDATA: path.join(profile, 'local'),
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(profile, 'profile'),
    CODEVALANCHE_DESKTOP_SETTINGS_PATH: path.join(profile, 'profile', 'settings.json'),
    CODEVALANCHE_WORKSPACE_ROOT: path.join(profile, 'workspaces'),
    CODEVALANCHE_DESKTOP_BROWSER_TEMP_DIR: path.join(temporary, 'browser-profiles'),
    CODEVALANCHE_DESKTOP_BROWSER_BACKEND: 'rust',
    CODEVALANCHE_TEST_SANDBOX_ROOT: path.join(temporary, 'platform-sandbox'),
    CODEVALANCHE_AUDIT_LOCAL_CHAIN: '1',
    PLAYWRIGHT_BROWSERS_PATH: path.join(directory, 'scratchpad', 'fn5', 'browsers'),
    FN5_FRAME_BASELINE_DIR: path.join(directory, 'scratchpad', 'fn5', 'frames', 'source-baseline'),
    FN5_SCREENSHOT_BASELINE_DIR: path.join(directory, 'audit', 'FN-5', 'baseline', 'screenshots'),
  })
  if (!env.RUSTUP_HOME && originalHome) env.RUSTUP_HOME = path.join(originalHome, '.rustup')
  if (!env.CARGO_HOME && originalHome) env.CARGO_HOME = path.join(originalHome, '.cargo')
  return env
}

function repositoryFiles(directory) {
  const result = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'tests', 'desktop/bridge/__tests__'], { cwd: directory, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error('Could not inventory the browser tests.')
  return [...new Set(result.stdout.split('\0').filter(Boolean))]
}
export function browserTestFiles(directory) {
  return repositoryFiles(directory).filter(file => {
    if (!testPattern.test(file) || path.basename(file).startsWith('fn5-') || /\/fn5-browser-[^/]+\//u.test(file) || /\/(?:_?fixtures|rust)\//u.test(file)) return false
    return /browser/iu.test(path.basename(file)) || browserImports.test(fs.readFileSync(path.join(directory, file), 'utf8'))
  }).sort()
}
/** Keyword discovery also finds browser-driven tests of neighboring products. */
export function browserTestOwnership(file) {
  if (file === 'tests/updates/codevalanche-user-browser-installed-acceptance.test.mts') return { owner: 'FN-8', reason: 'Static Studio export hydration or installed NSIS/release acceptance requires the complete packaged application; this is the packaging qualification, separate from preview CDP and the native Windows functional fixture.' }
  if (/(?:^|\/)browser-remote[^/]*\.test\./u.test(file)) return { owner: 'browser-remote', reason: 'The public browser-remote frontend, device transport and its build are a separate product from the desktop preview CDP owner.' }
  return { owner: 'FN-5', reason: 'Preview browser contracts, callers, shared boundaries or conservation references.' }
}
function newNodeTests(directory) {
  return repositoryFiles(directory).filter(file => testPattern.test(file) && (path.basename(file).startsWith('fn5-browser-') || /\/fn5-browser-[^/]+\//u.test(file))).sort()
}
function nativeManifests(directory) {
  return fs.readdirSync(path.join(directory, 'tests', 'adapters'), { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.startsWith('fn5-browser-'))
    .map(entry => path.join('tests', 'adapters', entry.name, 'Cargo.toml'))
    .filter(file => fs.existsSync(path.join(directory, file))).sort()
}
function chromiumPath(env, headless = true) {
  const explicit = headless ? env.FN5_CHROMIUM : env.FN5_FRAME_CHROMIUM
  if (explicit && fs.existsSync(explicit)) return explicit
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'desktop/native/rust/browser-runtime/src/pinned-browser.json'), 'utf8'))
  const browser = manifest.browsers.find(browser => browser.name === (headless ? 'chromium-headless-shell' : 'chromium'))
  const host = process.platform === 'win32' ? 'win-x64' : `${process.platform === 'darwin' ? 'mac' : 'linux'}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`
  return path.join(env.PLAYWRIGHT_BROWSERS_PATH, `${browser.directoryName}-${browser.revision}`, browser.executables[host])
}
function prepare(env) {
  if (!env.CARGO_TARGET_DIR) throw new Error('Set CARGO_TARGET_DIR to the approved shared target before running the native browser lane.')
  for (const key of ['TEMP', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'CODEVALANCHE_DESKTOP_USER_DATA_DIR', 'CODEVALANCHE_WORKSPACE_ROOT', 'CODEVALANCHE_DESKTOP_BROWSER_TEMP_DIR']) fs.mkdirSync(env[key], { recursive: true })
  env.FN5_CHROMIUM = chromiumPath(env)
  env.FN5_FRAME_CHROMIUM = chromiumPath(env, false)
  env.FN5_CHROMIUM_HEADED = env.FN5_FRAME_CHROMIUM
  env.CODEVALANCHE_DESKTOP_BROWSER_EXECUTABLE = env.FN5_CHROMIUM
  const suffix = process.platform === 'win32' ? '.exe' : ''
  env.CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH = path.join(env.CARGO_TARGET_DIR, 'release', `codevalanche-native-host${suffix}`)
  env.CODEVALANCHE_CONTAINED_FS_PROBE_EXE = path.join(env.CARGO_TARGET_DIR, 'release', `codevalanche-contained-fs-probe${suffix}`)
  env.CODEVALANCHE_BRIDGE_TLS_HOST = path.join(env.CARGO_TARGET_DIR, 'release', `codevalanche-bridge-tls-host${suffix}`)
  env.CODEVALANCHE_TEST_CHROME = env.FN5_FRAME_CHROMIUM
  env.CODEVALANCHE_BROWSER_DEPS = path.join(root, 'node_modules')
  env.CODEVALANCHE_BROWSER_TEST_OUTPUT = path.join(env.TEMP, 'remote-browser-output')
  env.CODEVALANCHE_BROWSER_TEST_OPT_IN = '1'
  const openssl = process.env.CODEVALANCHE_TEST_OPENSSL || (process.platform === 'win32' && process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'Git', 'usr', 'bin', 'openssl.exe') : undefined)
  if (openssl && fs.existsSync(openssl)) env.CODEVALANCHE_TEST_OPENSSL = openssl
  fs.mkdirSync(env.CODEVALANCHE_BROWSER_TEST_OUTPUT, { recursive: true })
}
async function execute(name, command, args, env, outputDirectory, state) {
  const startedAt = new Date().toISOString()
  process.stdout.write(`${name}: running\n`)
  const log = path.join(outputDirectory, name.replace(/[^a-zA-Z0-9_.-]/gu, '-') + '.txt')
  const descriptor=fs.openSync(log,'w')
  let child
  try {
    child=await new Promise(resolve=>{
      let error
      const process_=spawn(command,args,{cwd:root,env,windowsHide:true,shell:false,stdio:['ignore',descriptor,descriptor]})
      const terminate=()=>{
        if(process_.exitCode!==null||process_.signalCode!==null||!process_.pid)return
        if(process.platform==='win32')spawnSync('taskkill.exe',['/PID',String(process_.pid),'/T','/F'],{windowsHide:true,stdio:'ignore',shell:false})
        else process_.kill('SIGTERM')
      }
      const interrupted=()=>{state.interrupted=true;error=new Error('The browser test command was interrupted.');terminate()}
      process.once('SIGINT',interrupted);process.once('SIGTERM',interrupted)
      const longConsentCase = args.some(argument => String(argument).includes('codevalanche-browser-consent-no-hidden-expiry-198.test.mts'))
      const timeout=setTimeout(()=>{error=new Error('The browser test command exceeded its bounded runtime.');terminate()},longConsentCase?900_000:name.startsWith('existing-')?180_000:1_200_000)
      timeout.unref()
      process_.once('error',failure=>{error=failure})
      process_.once('close',(status,signal)=>{
        clearTimeout(timeout);process.removeListener('SIGINT',interrupted);process.removeListener('SIGTERM',interrupted)
        resolve({status,signal,error})
      })
    })
  }
  finally {fs.closeSync(descriptor)}
  if(child.error)fs.appendFileSync(log,`\n${child.error.message}\n`)
  const output=fs.readFileSync(log,'utf8')
  const counter = expression => [...output.matchAll(expression)].at(-1)?.[1]
  const entry = { name, startedAt, finishedAt: new Date().toISOString(), command, args, status: child.status, signal: child.signal, passed: child.status === 0 && !child.error, tests: counter(/^# tests (\d+)$/gmu), pass: counter(/^# pass (\d+)$/gmu), fail: counter(/^# fail (\d+)$/gmu), log: path.relative(root, log).replaceAll('\\', '/') }
  process.stdout.write(`${name}: ${entry.passed ? 'PASS' : 'FAIL'}${entry.tests ? ` (${entry.pass}/${entry.tests})` : ''}\n`)
  return entry
}
export async function runNodeFiles(name, files, env, outputDirectory, state, record) {
  const { buildUncoveredNodeTestInvocations } = await import('../test-uncovered.mjs')
  const invocations=files.flatMap(file=>buildUncoveredNodeTestInvocations([file]))
  for(const [index,invocation]of invocations.entries()) {
    if (state.interrupted) break
    const args = [...invocation.args]
    const longConsentCase = args.some(argument => String(argument).includes('codevalanche-browser-consent-no-hidden-expiry-198.test.mts'))
    args.splice(args.indexOf('--test') + 1, 0, '--test-reporter=tap',longConsentCase?'--test-timeout=660000':'--test-timeout=120000','--test-isolation=none')
    record(await execute(`${name}-${index + 1}`, invocation.command, args, env, outputDirectory, state))
  }
}
export async function main(arguments_ = process.argv.slice(2)) {
  const options = new Set(arguments_)
  const supported = new Set(['--list', '--capture-baselines', '--existing-only', '--contracts-only', '--native-only', '--native-ui', '--ignore-disk-space', '--include-neighbors'])
  if (arguments_.some(option => !supported.has(option))) throw new Error('Unsupported browser lane option.')
  if (options.has('--capture-baselines') && arguments_.filter(option => option !== '--ignore-disk-space').length !== 1) throw new Error('Baseline capture is a separate preparation step; run verification afterward.')
  const discovered = browserTestFiles(root)
  const ownership = discovered.map(file => ({ file, ...browserTestOwnership(file) }))
  const neighbors = ownership.filter(entry => entry.owner !== 'FN-5')
  const existing = options.has('--include-neighbors') ? discovered : ownership.filter(entry => entry.owner === 'FN-5').map(entry => entry.file)
  if (options.has('--list')) { process.stdout.write(JSON.stringify({ existing, discovered, neighbors, native: nativeManifests(root), contracts: newNodeTests(root) }, null, 2) + '\n'); return 0 }
  const expectedNode = fs.readFileSync(path.join(root, '.node-version'), 'utf8').trim()
  if (process.versions.node !== expectedNode) throw new Error(`This lane requires Node ${expectedNode}; active ${process.versions.node}.`)
  // These lanes can compile native probes even when their entry point is Node.
  // Keep enough headroom for the shared Cargo target before starting a lane.
  const volume = fs.statfsSync(root, { bigint: true })
  if (!options.has('--ignore-disk-space') && volume.bavail * volume.bsize < 25n * 1024n ** 3n) throw new Error('Browser verification is paused: the workspace volume needs at least 25 GiB free. No cleanup was attempted.')
  const env = createBrowserTestEnvironment(root)
  prepare(env)
  const outputDirectory = path.join(root, 'audit', 'FN-5', 'verification')
  fs.mkdirSync(outputDirectory, { recursive: true })
  fs.writeFileSync(path.join(outputDirectory, 'existing-browser-inventory.json'), JSON.stringify({ selected: existing, ownership, includeNeighbors: options.has('--include-neighbors') }, null, 2) + '\n')
  const state = { interrupted: false }
  const report = { startedAt: new Date().toISOString(), node: process.versions.node, rust: rustVersion, platform: process.platform, existingFiles: existing.length, discoveredFiles: discovered.length, neighboringFiles: neighbors, includeNeighbors: options.has('--include-neighbors'), results: [] }
  const save = () => fs.writeFileSync(path.join(outputDirectory, 'run.json'), JSON.stringify(report, null, 2) + '\n')
  const record = entry => { report.results.push(entry); save() }
  const buildFailed = () => report.results.some(entry => entry.name.startsWith('build-') && !entry.passed)
  const mayVerify = () => !state.interrupted && !buildFailed()
  if (options.has('--capture-baselines')) {
    if (!fs.existsSync(env.FN5_CHROMIUM)) throw new Error('Install the pinned synthetic browser before capturing Source baselines.')
    report.mode = 'source-baseline-capture'
    for (const script of ['fn5-browser-cdp-baseline.mts', 'fn5-browser-cdp-policy-raw.mts', 'fn5-browser-cdp-selectors.mts', 'fn5-browser-cdp-context.mts', 'fn5-browser-cdp-typing.mts', 'fn5-browser-cdp-screenshot.mts', 'fn5-browser-frames-baseline.mts']) {
      if (state.interrupted) break
      const sourceEnv = script === 'fn5-browser-frames-baseline.mts' ? { ...env, FN5_CHROMIUM: env.FN5_FRAME_CHROMIUM } : env
      record(await execute(`source-${path.basename(script, '.mts')}`, process.execPath, ['--experimental-strip-types', path.join('tests', 'adapters', script)], sourceEnv, outputDirectory, state))
    }
    report.interrupted = state.interrupted
    report.finishedAt = new Date().toISOString(); save()
    return state.interrupted ? 130 : report.results.every(entry => entry.passed) ? 0 : 1
  }
  const typing = JSON.parse(fs.readFileSync(path.join(root, 'tests', 'adapters', 'fn5-browser-native', 'typing-baseline.json'), 'utf8'))
  const policy = JSON.parse(fs.readFileSync(path.join(root, 'tests', 'adapters', 'fn5-browser-native', 'policy-raw-baseline.json'), 'utf8'))
  if (typing.captured !== true || policy.captured !== true
    || !fs.existsSync(path.join(env.FN5_FRAME_BASELINE_DIR, 'baseline.json'))
    || !fs.existsSync(path.join(env.FN5_SCREENSHOT_BASELINE_DIR, 'sizes.json'))) {
    throw new Error('Source baselines are incomplete. After the resource pause, run test:fn5:prepare and inspect its captured artifacts before verification.')
  }
  const all = !options.has('--existing-only') && !options.has('--contracts-only') && !options.has('--native-only')
  if (options.has('--existing-only') && !options.has('--contracts-only') && !options.has('--native-only')) {
    record(await execute('build-browser-test-host', 'cargo', [`+${rustVersion}`, 'build', '--locked', '--offline', '--manifest-path', 'tests/adapters/fn5-browser-ingress/Cargo.toml', '--bin', 'browser-test-host'], env, outputDirectory, state))
    if (mayVerify()) {
      const entry = await execute('build-native-runtime-unit', 'cargo', [`+${rustVersion}`, 'test', '--locked', '--offline', '--no-run', '--message-format=json', '--manifest-path', 'desktop/native/rust/browser-runtime/Cargo.toml', '--lib'], env, outputDirectory, state)
      record(entry)
      if (entry.passed) recordRuntimeUnitArtifact(root, path.join(root, entry.log))
    }
  }
  if (all || options.has('--native-only') || options.has('--contracts-only')) {
    if (!fs.existsSync(env.FN5_CHROMIUM)) throw new Error('The pinned browser is absent; install Chromium into PLAYWRIGHT_BROWSERS_PATH inside this worktree before running the native lane.')
    for (const manifest of nativeManifests(root)) {
      if (!mayVerify()) break
      record(await execute(`build-${path.basename(path.dirname(manifest))}`, 'cargo', [`+${rustVersion}`, 'build', '--locked', '--offline', '--manifest-path', manifest], env, outputDirectory, state))
      const features = path.basename(path.dirname(manifest)) === 'fn5-browser-ingress' ? ['--features', 'browser-ingress-queue-fixture'] : []
      if (mayVerify() && (all || options.has('--native-only'))) record(await execute(`native-${path.basename(path.dirname(manifest))}`, 'cargo', [`+${rustVersion}`, 'test', '--locked', '--offline', '--manifest-path', manifest, ...features, '--', '--test-threads=1'], env, outputDirectory, state))
    }
    for (const crate of ['browser-cdp', 'browser-runtime', 'browser-consent', 'browser-data', 'browser-bootstrap']) {
      if (!mayVerify()) break
      const entry = await execute(`native-unit-${crate}`, 'cargo', [`+${rustVersion}`, 'test', '--locked', '--offline', ...(crate === 'browser-runtime' ? ['--message-format=json'] : []), '--manifest-path', `desktop/native/rust/${crate}/Cargo.toml`, '--lib', '--', '--test-threads=1'], env, outputDirectory, state)
      record(entry)
      if (crate === 'browser-runtime' && entry.passed) recordRuntimeUnitArtifact(root, path.join(root, entry.log))
    }
  }
  if (mayVerify() && (all || options.has('--contracts-only'))) await runNodeFiles('contracts', newNodeTests(root), env, outputDirectory, state, record)
  if (mayVerify() && (all || options.has('--existing-only'))) await runNodeFiles('existing', existing, env, outputDirectory, state, record)
  if (mayVerify() && all) record(await execute('typescript', process.execPath, ['node_modules/typescript7/bin/tsc', '--noEmit', '--incremental','false','-p', 'tsconfig.typecheck.json'], env, outputDirectory, state))
  if (mayVerify() && options.has('--native-ui')) {
    record(await execute('native-webview2-ui', 'cargo', [`+${rustVersion}`, 'test', '--locked', '--offline', '--manifest-path', 'desktop/src-tauri/Cargo.toml', '--test', 'native_user_browser', '--', '--ignored', '--nocapture', '--test-threads=1'], env, outputDirectory, state))
  }
  report.interrupted = state.interrupted
  if (buildFailed()) report.stoppedReason = 'Native build failed; dependent verification was not run against an older executable.'
  report.finishedAt = new Date().toISOString(); save()
  if (state.interrupted) return 130
  return report.results.every(entry => entry.passed) ? 0 : 1
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await main() } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1 }
}
