import { getEnvironment } from '../../lib/config/environment.ts'
import { rustEnvironment } from '../rust-toolchain.mjs'
import { spawn, spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { fingerprint, productLockfiles, readCache } from './local-ci-inputs.mjs'

export function workerLimit(requested, cores = os.availableParallelism()) {
  return Math.max(1, Math.min(requested ?? cores, cores))
}
export function withDependencies(selected, all) {
  const result = [], seen = new Set(), active = new Set()
  function add(step) {
    if (active.has(step.id)) throw new Error(`Cyclic dependency: ${step.id}`)
    if (seen.has(step.id)) return
    active.add(step.id)
    for (const id of step.deps ?? []) {
      const dep = all.find(candidate => candidate.id === id)
      if (!dep) throw new Error(`Missing dependency ${id} for ${step.id}`)
      add(dep)
    }
    active.delete(step.id); seen.add(step.id); result.push(step)
  }
  selected.forEach(add)
  return result
}
function probe(command, root) {
  return spawnSync(`${command} --version`, {cwd:root,env:rustEnvironment(),shell:true,encoding:'utf8',windowsHide:true,timeout:15000})
}
export function runtimeVersions(root) {
  const rustRoot = path.join(root,'desktop/native/rust')
  const cwd = existsSync(rustRoot) ? rustRoot : root
  const version = (command, directory = root) => { const result=probe(command,directory); return result.status===0 ? result.stdout.trim() : 'unavailable' }
  return {node:process.version,rust:version('rustc'),nativeRust:version('rustc',cwd),cargo:version('cargo'),npm:version('npm'),platform:process.platform,arch:process.arch}
}
export async function preflight(step, root, runtime) {
  if (step.platform && step.platform !== runtime.platform) return `necesită ${step.platform}; gazdă actuală ${runtime.platform}`
  if (step.arch && step.arch !== runtime.arch) return `necesită arhitectură ${step.arch}; actuală ${runtime.arch}`
  for (const tool of step.tools ?? []) {
    const result = probe(tool,path.resolve(root,step.cwd ?? '.'))
    if (result.status !== 0) return `unealtă indisponibilă: ${tool} --version (${result.error?.message ?? ((result.stderr || result.stdout).trim() || `exit ${result.status}`)})`
  }
  if (step.browser) {
    try {
      const require = createRequire(path.join(root,'package.json'))
      require.resolve('@playwright/test')
      const {chromium} = require('playwright')
      if (!existsSync(chromium.executablePath())) return 'browser Chromium Playwright lipsește; instalați cu npx playwright install chromium'
      // Existence alone misses absent OS libraries (libnss, libatk, etc.).
      const browser = await chromium.launch({headless:true})
      await browser.close()
    } catch (error) {
      return `Playwright/Chromium indisponibil: ${error.message}`
    }
  }
  return null
}
function launch(step, root, log, inherited) {
  const env=rustEnvironment(inherited)
  return new Promise(resolve => {
    const startedAt=Date.now()
    const fd=openSync(path.join(root,log),'a')
    let child
    try {
      child=step.argv
        ? spawn(step.argv[0],step.argv.slice(1),{cwd:path.resolve(root,step.cwd ?? '.'),stdio:['ignore',fd,fd],env,windowsHide:true})
        : spawn(step.command,{cwd:path.resolve(root,step.cwd ?? '.'),shell:true,stdio:['ignore',fd,fd],env,windowsHide:true})
    } catch (error) { closeSync(fd); resolve({code:1,error:error.message,startedAt,finishedAt:Date.now(),ms:Date.now()-startedAt}); return }
    child.once('error',error=> { step.launchError=error.message })
    child.once('close',(code,signal)=> {
      closeSync(fd)
      resolve({code:code ?? 1,signal,error:step.launchError,startedAt,finishedAt:Date.now(),ms:Date.now()-startedAt})
    })
  })
}
export function testBatches(executable, flags, tests, maxLength = 24000) {
  const prefix = [executable, ...flags], batches = []
  const base = prefix.map(arg => JSON.stringify(arg)).join(' ').length
  let batch = [...prefix], length = base
  for (const file of tests) {
    // Count quotes as well as separators, including paths containing spaces on Windows.
    const cost = JSON.stringify(file).length + 1
    if (length + cost > maxLength && batch.length > prefix.length) {
      batches.push(batch); batch = [...prefix]; length = base
    }
    batch.push(file)
    length += cost
  }
  if (batch.length > prefix.length) batches.push(batch)
  return batches
}
async function run(step, root, log, env) {
  if (step.argvBatches) {
    const startedAt = Date.now()
    let code = 0
    for (const [index, argv] of step.argvBatches.entries()) {
      writeFileSync(path.join(root, log), `\n=== test batch ${index + 1}/${step.argvBatches.length}\n`, {flag:'a'})
      const result = await launch({...step, argv}, root, log, env)
      if (result.code !== 0) code = result.code
    }
    return {code, startedAt, finishedAt:Date.now(), ms:Date.now()-startedAt}
  }
  if (step.action === 'cargo-audit') {
    const locks=productLockfiles(root)
    if (!locks.length) return {code:1,error:'no product Cargo.lock found',ms:0}
    const startedAt=Date.now()
    let code=0
    for (const lock of locks) {
      writeFileSync(path.join(root,log),`\n=== cargo audit ${lock}\n`,{flag:'a'})
      const result=await launch({...step,argv:['cargo-audit','audit','--file',lock]},root,log,env)
      if (result.code!==0) code=1
    }
    return {code,startedAt,finishedAt:Date.now(),ms:Date.now()-startedAt}
  }
  if (step.action === 'supervisor-build') {
    // The build script emits a JSON receipt on stdout. Preserve it byte-for-byte,
    // then bind that exact receipt for the dependent Windows lifecycle check.
    const receipt=path.join(root,'test-results/process-supervisor-rust-build.json')
    const result=await launch({...step,command:'node scripts/build-codevalanche-process-supervisor-rust.mjs --profile release'},root,log,env)
    if (result.code===0) {
      try {
        const raw=readFileSync(path.join(root,log),'utf8')
        const parsed=JSON.parse(raw)
        if (typeof parsed.executablePath!=='string' || !existsSync(parsed.executablePath)) throw new Error('supervisor build receipt has no executable')
        writeFileSync(receipt,raw)
        env.CODEVALANCHE_NATIVE_SUPERVISOR_EXE=parsed.executablePath
        env.CODEVALANCHE_NATIVE_SUPERVISOR_BUILD_RECEIPT=receipt
      } catch (error) { return {...result,code:1,error:error.message} }
    }
    return result
  }
  return launch({...step},root,log,env)
}
function outputFingerprint(root, step, runtime) {
  if (!step.outputs?.length) return 'none'
  const hash = createHash('sha256')
  try {
    for (const pattern of step.outputs) {
      const file = pattern.replace('{exe}', runtime.platform === 'win32' ? '.exe' : '')
      hash.update(file).update(readFileSync(path.join(root, file)))
    }
    return hash.digest('hex')
  } catch { return null }
}
function bindSupervisorReceipt(root, env) {
  const receipt=path.join(root,'test-results/process-supervisor-rust-build.json')
  const parsed=JSON.parse(readFileSync(receipt,'utf8'))
  if (typeof parsed.executablePath!=='string' || !existsSync(parsed.executablePath)) throw new Error('supervisor build receipt has no executable')
  env.CODEVALANCHE_NATIVE_SUPERVISOR_EXE=parsed.executablePath
  env.CODEVALANCHE_NATIVE_SUPERVISOR_BUILD_RECEIPT=receipt
}
export async function executeSteps({root,steps,options,runtime}) {
  const cache=readCache(root), results=new Map(), pending=[...steps], running=new Map(), locks=new Set()
  const dir=`test-results/local-ci-logs/${Date.now()}-${randomUUID().slice(0,8)}`
  mkdirSync(path.join(root,dir),{recursive:true})
  const env={...getEnvironment(),CI:'true'}
  // Child test commands must own their runner context, including when CI is invoked by a test.
  delete env.NODE_TEST_CONTEXT
  const limit=workerLimit(options.jobs)
  let failed=false
  function record(step, result) {
    results.set(step.id,{...step,ms:0,code:null,...result})
    if (result.status==='FAIL' || result.status==='NERULAT') failed=true
  }
  function skip(step,reason) {
    const log=`${dir}/${step.id}.log`
    writeFileSync(path.join(root,log),`NERULAT: ${reason}\n`)
    record(step,{status:'NERULAT',reason,log})
  }
  while (pending.length || running.size) {
    for (let index=0;index<pending.length && running.size<limit;) {
      const step=pending[index]
      if ((step.deps??[]).some(id=>!results.has(id))) {index++;continue}
      if ((step.resources??[]).some(resource=>locks.has(resource))) {index++;continue}
      pending.splice(index,1)
      // Prerequisites are checked before cache: an old PASS never masks a missing tool.
      const blocked=await preflight(step,root,runtime)
      if (blocked) {delete cache[step.id];skip(step,blocked);continue}
      const badDep=(step.deps??[]).find(id=>!['PASS','CACHED'].includes(results.get(id).status))
      if (badDep) {skip(step,`dependență ${badDep}: ${results.get(badDep).status}`);continue}
      if (failed&&!options.keepGoing) {skip(step,'oprit după un eșec anterior (--keep-going pentru continuare)');continue}
      const key=options.noCache || step.cache===false ? null : fingerprint(root,step,runtime)
      const log=`${dir}/${step.id}.log`
      if (!options.noCache && step.cache!==false && cache[step.id]?.key===key && outputFingerprint(root,step,runtime) !== null && cache[step.id].outputs===outputFingerprint(root,step,runtime)) {
        writeFileSync(path.join(root,log),`sărit, neschimbat; ultima rulare verde ${cache[step.id].passedAt}\n`)
        if (step.action==='supervisor-build') bindSupervisorReceipt(root,env)
        record(step,{status:'CACHED',reason:'sărit, neschimbat',log});continue
      }
      delete cache[step.id]
      writeFileSync(path.join(root,log),'')
      for (const resource of step.resources??[]) locks.add(resource)
      running.set(step.id,run(step,root,log,env).then(result=> {
        const status=result.code===0 ? 'PASS' : 'FAIL'
        const informational=step.informational && result.code===1
        const verdict=informational ? 'INFO' : status
        record(step,{...result,status:verdict,log,reason:informational?'raport informativ; consultați logul':result.error??(result.code?`exit ${result.signal??result.code}`:'')})
        if (status==='PASS' && key!==null && fingerprint(root,step,runtime)===key) cache[step.id]={key,outputs:outputFingerprint(root,step,runtime),passedAt:new Date().toISOString()}
        for (const resource of step.resources??[]) locks.delete(resource)
        running.delete(step.id)
      }))
    }
    if (running.size) await Promise.race(running.values())
    else if (pending.length) throw new Error(`Unresolved step dependencies: ${pending.map(step=>step.id).join(', ')}`)
  }
  const cachePath=path.join(root,'test-results/local-ci-cache.json')
  const temp=`${cachePath}.${randomUUID()}.tmp`
  writeFileSync(temp,JSON.stringify({schema:'codevalanche.local-ci-cache@1',entries:cache},null,2)+'\n')
  renameSync(temp,cachePath)
  return steps.map(step=>results.get(step.id))
}
