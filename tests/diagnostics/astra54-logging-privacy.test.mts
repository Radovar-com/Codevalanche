import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { redactCodevalancheDiagnosticTextStrict } from "../../lib/desktop/diagnostics/codevalancheDiagnosticsRedaction.ts"
import { appendRotatingLogLine } from "../../lib/observability/rotatingFile.ts"

export const secrets = [
  "sk-proj-Fake54abcdefghijklmnop123456", "ghp_Fake54abcdefghijklmnop123456", "xoxb-1234567890-Fake54abcdefghijklmnop",
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJGQUtFNTQifQ.Fake54abcdefghijklmnop",
  "-----BEGIN PRIVATE KEY-----\nFake54PemBodyabcdefghijk\n-----END PRIVATE KEY-----",
  "urlPassword54", "opaque-oauth-54", "fake54@example.org", "Maria O'Ștefănescu", "private conversation 54", "private file bytes 54",
]

test("Pino guardian: sensitive fields, free text, Errors, bindings and format arguments never reach either sink", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "astra54-logger-"))
  try {
    for (const file of [false, true]) {
      const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", `
        const { createLogger, flushObservabilityLogs } = await import('./lib/observability/logger.ts');
        const s = ${JSON.stringify(secrets)};
        const logger = createLogger('diagnostics.audit');
        for (const value of s.slice(0, 5)) logger.info({ detail: value }, 'probe');
        logger.info({ detail: 'https://user:' + s[5] + '@example.org/path?refresh_token=' + s[6] });
        logger.info({ detail: s[7] + ' C:\\\\Users\\\\' + s[8] + '\\\\app' });
        for (const field of ['prompt','conversationContent','fileContents','requestBody','responseBody','refreshToken','oauthToken','cookie','newSensitiveToken']) {
          logger.info({ [field]: s[9], nested: { [field]: s[10] } }, 'metadata');
        }
        let deep = { password: s[6] }; for (let i=0;i<12;i++) deep = { next: deep }; logger.info(deep);
        logger.info({ detail: new URL('https://user:' + s[5] + '@example.org') });
        logger.child({ password: s[6], detail: s[7] }).info('child');
        logger.info('format %j', { password: s[6], prompt: s[9] });
        logger.error({ error: new Error('failed ' + s[2]) }, 'failed');
        logger.error('failed'); await flushObservabilityLogs();
      `], { cwd: process.cwd(), encoding: "utf8", env: { ...process.env, CODEVALANCHE_LOG_LEVEL: "info", CODEVALANCHE_DESKTOP_USER_DATA_DIR: root, CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH: file ? root : "" } })
      assert.equal(child.status, 0, child.stderr)
      const output = file ? await readFile(path.join(root, "logs", "sidecar.log"), "utf8") : child.stdout
      const parsed = output.trim().split("\n").map(line => JSON.parse(line))
      const strings = (value: unknown): string => typeof value === "string" ? value
        : value && typeof value === "object" ? Object.values(value).map(strings).join("\n") : ""
      const wire = strings(parsed)
      const survivors = secrets.filter(secret => wire.includes(secret) || output.includes(secret))
      assert.deepEqual(survivors, [], `sink=${file ? "file" : "stdout"}`)
      assert.ok(parsed.length > 15)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("personal path normalization removes the whole Unicode account, including JSON and URL encodings", () => {
  const name = secrets[8]
  const win = `C:\\Users\\${name}\\app\\state.json`
  for (const raw of [win, win.replaceAll('\\', '\\\\'), win.replaceAll('\\', '/'), encodeURIComponent(win), encodeURIComponent(encodeURIComponent(win)), `/Users/${name}/app`]) {
    const result = redactCodevalancheDiagnosticTextStrict(raw)
    for (const part of [name, "Ștefănescu", "O'", encodeURIComponent(name), encodeURIComponent(encodeURIComponent(name))]) {
      assert.ok(!result.includes(part), 'account fragment survived')
    }
    assert.ok(result.includes('<home>'))
  }
})

test("active file is bounded immediately, even when one UTF-8 record exceeds the budget", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "astra54-large-"))
  try {
    const logPath = path.join(root, "log")
    await appendRotatingLogLine({ logPath, line: 'ă'.repeat(1000) + '\n', maxBytes: 128, generations: 3 })
    assert.ok((await readFile(logPath)).length <= 128)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("one simulated hour of errors cannot grow disk when rotation is obstructed", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "astra54-hour-"))
  try {
    const logPath = path.join(root, "log")
    await appendRotatingLogLine({ logPath, line: 'seed\n', maxBytes: 512, generations: 3 })
    const fs = await import('node:fs/promises')
    const broken = { ...fs, rename: async () => { throw new Error('EACCES') } }
    for (let second = 0; second < 3600; second++) {
      await appendRotatingLogLine({ logPath, line: `error ${second} ${'x'.repeat(80)}\n`, maxBytes: 512, generations: 3, fileSystem: broken })
    }
    const names = await readdir(root)
    for (const name of names) assert.ok((await readFile(path.join(root, name))).length <= 512, name)
    assert.ok(names.length <= 3)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("every Pino warning/error has a stable code across changing private failure details", () => {
  const child = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '--eval', `
    const {createLogger}=await import('./lib/observability/logger.ts');
    const log=createLogger('diagnostics.disk');
    log.error({error:new Error('failed alpha')},'failed %s','one');
    log.error({error:new Error('failed beta')},'failed %s','two');
    log.warn({code:'disk_unavailable'},'failed');
  `], { encoding:'utf8', env:{...process.env,CODEVALANCHE_LOG_LEVEL:'info',CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH:''} })
  assert.equal(child.status,0,child.stderr)
  const lines=child.stdout.trim().split('\n').map(line=>JSON.parse(line))
  assert.ok(lines.every(line=>typeof line.code==='string' && line.code.length>0))
  assert.equal(lines[0].code,lines[1].code)
  assert.equal(lines[2].code,'disk_unavailable')
})

test('guardian: nested Errors cannot smuggle arbitrary enumerable content or custom serialization',()=>{
  const child=spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','--eval',`
    const {createLogger}=await import('./lib/observability/logger.ts');
    const error=Object.assign(new Error('disk unavailable'),{fileContents:'PRIVATE_ERROR_CONTENT_54'});
    createLogger('guard').info({nested:{error}});
  `],{encoding:'utf8',env:{...process.env,CODEVALANCHE_LOG_LEVEL:'info',CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH:''}})
  assert.equal(child.status,0,child.stderr)
  assert.ok(!child.stdout.includes('PRIVATE_ERROR_CONTENT_54'))
})

test('guardian: post-serialization output cannot reintroduce sensitive fields',()=>{
  const child=spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','--eval',`
    const {createLogger}=await import('./lib/observability/logger.ts');
    const log=createLogger('guard');
    log.info({value:{toJSON(){return {password:'PRIVATE_SERIALIZATION_54',prompt:'PRIVATE_SERIALIZATION_54'}}}});
    log.child({}, {serializers:{value(){return {password:'PRIVATE_SERIALIZER_54'}}}}).info({value:'ordinary'});
    log.child({value:'ordinary'}, {serializers:{value(){return 'PRIVATE_BINDING_54'}}}).info('binding');
    log.child({}, {formatters:{log(obj){return {...obj,prompt:'PRIVATE_FORMATTER_54'}}}}).info({count:1});
  `],{encoding:'utf8',env:{...process.env,CODEVALANCHE_LOG_LEVEL:'info',CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH:''}})
  assert.equal(child.status,0,child.stderr)
  for (const secret of ['PRIVATE_SERIALIZATION_54','PRIVATE_SERIALIZER_54','PRIVATE_BINDING_54','PRIVATE_FORMATTER_54']) assert.ok(!child.stdout.includes(secret),secret)
})

test('error subclasses retain their identity and suppression notices carry a stable code',()=>{
  const child=spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','--eval',`
    let clock=0; Date.now=()=>clock;
    const {createLogger}=await import('./lib/observability/logger.ts');
    const log=createLogger('guard');
    log.error({error:new TypeError('first')},'failure');
    log.error({code:'disk_unavailable'},'failed'); clock=60001; log.error({code:'disk_unavailable'},'failed');
  `],{encoding:'utf8',env:{...process.env,CODEVALANCHE_LOG_LEVEL:'info',CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH:''}})
  assert.equal(child.status,0,child.stderr)
  const lines=child.stdout.trim().split('\n').map(line=>JSON.parse(line))
  assert.equal(lines[0].error.name,'TypeError')
  assert.equal(lines[0].error.type,'TypeError')
  assert.ok(lines.every(line=>typeof line.code==='string'&&line.code.length>0))
})

test('guardian covers every supported API key family in real Pino output',()=>{
  const keys = [
    'sk-ant-abcdefgh1234','sk-proj-abcdefgh1234','sk-abcdefgh123456',
    ...['ghp_','gho_','ghu_','ghs_','ghr_','github_pat_'].map(prefix=>prefix+'Fake54Abcdefghijklmnop123456'),
    ...['xoxb-','xoxa-','xoxp-','xoxr-','xoxs-','xoxe-'].map(prefix=>prefix+'Fake54Abcdefgh123456'),
    ...['sk_live_','pk_test_','rk_live_'].map(prefix=>prefix+'Fake54Abcdefgh123456'),
    'AIzaFake54Abcdefghijklmnop123456789012345', 'AKIAIOSFODNN7EXAMPLE',
    'glpat-Fake54Abcdefgh123456','hf_Fake54Abcdefghijklmnop123456','npm_Fake54Abcdefghijklmnop123456',
    'ya29.Fake54Abcdefghijklmnop123456','dop_v1_0123456789abcdef0123456789abcdef',
  ]
  const child=spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','--eval',`
    const {createLogger}=await import('./lib/observability/logger.ts');
    const log=createLogger('key_guard'); for(const key of ${JSON.stringify(keys)}) log.info({detail:key},'key probe');
  `],{encoding:'utf8',env:{...process.env,CODEVALANCHE_LOG_LEVEL:'info',CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH:''}})
  assert.equal(child.status,0,child.stderr)
  assert.equal(child.stdout.trim().split('\n').length,keys.length)
  for (const key of keys) assert.ok(!child.stdout.includes(key),'key family survived')
})

test('circular Error context is bounded and never crashes the logging caller',()=>{
  const child=spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','--eval',`
    const {createLogger}=await import('./lib/observability/logger.ts');
    const error=new Error('failure'); error.context={error,password:'PRIVATE_CYCLE_54'};
    createLogger('guard').error({error},'failed');
  `],{encoding:'utf8',env:{...process.env,CODEVALANCHE_LOG_LEVEL:'info',CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH:''}})
  assert.equal(child.status,0,child.stderr)
  assert.ok(!child.stdout.includes('PRIVATE_CYCLE_54'))
  assert.ok(child.stdout.includes('[redacted]'))
})
