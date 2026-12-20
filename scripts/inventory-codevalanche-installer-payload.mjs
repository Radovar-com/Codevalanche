import { existsSync, globSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP, planCodevalancheDesktopTauriPayload } from './codevalanche-desktop-tauri-payload.mjs'
const root = fileURLToPath(new URL('../', import.meta.url))

function component(destination) {
  const value = destination.replaceAll('\\','/')
  if (/\.(?:js|css|mjs|cjs)\.map$/iu.test(value)) return 'sourceMaps'
  if (/(?:^|\/)(?:tests|__tests__|docs)(?:\/|$)|\.(?:test|spec)\.[^/]+$|\.md$/iu.test(value)
    && !/(?:license|licence|notice|copying)/iu.test(value)) return 'testsAndDocs'
  if (/\.(?:png|jpe?g|webp|gif|bmp|ico|svg)$/iu.test(value)) return 'images'
  if (/runtime\/node\//u.test(value)) return 'node'
  if (/runtime\/whisper-server\//u.test(value)) return 'whisper'
  if (/runtime\/computer-use\//u.test(value)) return 'computerUse'
  if (/runtime\/engine-host\/.*(?:llama|ggml)/iu.test(value)) return 'llama'
  if (/runtime\/engine-host\//u.test(value)) return 'engineHost'
  if (/app\/\.next\/standalone\//u.test(value)) return 'standalone'
  if (/runtime\/codex-cli\//u.test(value)) return 'codexCli'
  if (/runtime\/cli-update\//u.test(value)) return 'cliUpdate'
  return 'other'
}

/** Logical deployed bytes, without assuming that a missing source has size zero. */
export function inventoryPayload({ sourceBase, resourceMap }) {
  const components = Object.fromEntries(['node','engineHost','whisper','computerUse','llama','standalone','images','sourceMaps','testsAndDocs','codexCli','cliUpdate','other'].map(key=>[key,{bytes:0,files:0,mb:0}]))
  const sources = [], missing = [], destinations = new Set()
  let totalBytes = 0
  for (const [source, target] of Object.entries(resourceMap)) {
    const resolved = path.resolve(sourceBase,source)
    const matches = /[*?[]/u.test(source) ? globSync(resolved) : existsSync(resolved) ? [resolved] : []
    // Absolute sources are temporary staged app copies, never persisted as host paths.
    const label = path.isAbsolute(source) ? `staged/${path.basename(source.replace(/[\\/]+$/u,''))}/` : source
    if (!matches.length) { missing.push(label); sources.push({source:label,target,status:'missing',bytes:null,mb:null,files:0}); continue }
    let bytes = 0, files = 0
    const walk = (file, destination, ancestors = new Set()) => {
      const stat = statSync(file)
      if (stat.isDirectory()) {
        const real = realpathSync(file)
        if (ancestors.has(real)) throw new Error('Payload directory cycle')
        const next = new Set(ancestors).add(real)
        for (const entry of readdirSync(file)) walk(path.join(file,entry),path.posix.join(destination,entry),next)
      } else if (stat.isFile()) {
        if (destinations.has(destination)) throw new Error(`Overlapping payload destination: ${destination}`)
        destinations.add(destination)
        const category = components[component(destination)]
        category.bytes += stat.size; category.files++
        bytes += stat.size; files++; totalBytes += stat.size
      }
    }
    for (const match of matches) {
      const isDir = statSync(match).isDirectory()
      const destination = isDir || !target.endsWith('/') ? target : path.posix.join(target,path.basename(match))
      walk(match,destination)
    }
    sources.push({source:label,target,status:'measured',bytes,mb:bytes/1_000_000,files})
  }
  for (const category of Object.values(components)) category.mb = category.bytes/1_000_000
  return {schema:1,scope:'Resource map only; uncompressed logical bytes, MB = 1,000,000 bytes. Shell EXE and NSIS compression not measured.',platform:process.platform,arch:process.arch,complete:missing.length===0,totalBytes,totalMb:totalBytes/1_000_000,components,sources,missing}
}

/** Parse `7zz l -slt`: NSIS solid compression has no per-component packed size. */
export function inventoryNsisListing(listing, artifact) {
  const body = listing.split(/^-{10}\r?$/mu)[1]
  if (!body) throw new Error('Invalid NSIS listing')
  const components = {}, entries = [], unknownSizes = []
  let totalBytes = 0
  for (const block of body.split(/\r?\n\r?\n/u)) {
    const name = /^Path = (.+)$/mu.exec(block)?.[1]?.trim()
    const size = /^Size = (\d+)$/mu.exec(block)?.[1]
    if (!name) continue
    if (size === undefined) { unknownSizes.push(name); continue }
    const bytes = Number(size)
    const key = component(name)
    const category = components[key] ??= {bytes:0,files:0,mb:0}
    category.bytes += bytes; category.files++
    entries.push({path:name,bytes,component:key}); totalBytes += bytes
  }
  if (!entries.length) throw new Error('Empty NSIS listing')
  for (const category of Object.values(components)) category.mb=category.bytes/1_000_000
  return {schema:1, scope:'Listed archived files with known sizes; extract to measure unknown sizes. NSIS solid compression prevents meaningful packed sizes per component.',complete:unknownSizes.length===0,unknownSizes,artifact,totalBytes,totalMb:totalBytes/1_000_000,files:entries.length,components,largestFiles:entries.sort((a,b)=>b.bytes-a.bytes).slice(0,30)}
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  // `--payload <profile>` measures one installer profile (FN-8: full vs native).
  const profileIndex = process.argv.indexOf('--payload')
  const resourceMap = profileIndex >= 0
    ? Object.fromEntries(Object.entries(planCodevalancheDesktopTauriPayload(process.argv[profileIndex+1]).resources).filter(([,destination])=>destination!==null))
    : CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP
  const report = inventoryPayload({sourceBase:path.join(root,'desktop','src-tauri'),resourceMap})
  const text = JSON.stringify(report,null,2)+'\n'
  const index = process.argv.indexOf('--out')
  if (index >= 0) writeFileSync(path.resolve(process.argv[index+1]),text)
  else process.stdout.write(text)
  if (process.argv.includes('--require-complete') && !report.complete) process.exitCode=1
}
