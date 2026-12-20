import { execFileSync } from 'node:child_process'
import { createWriteStream, readFileSync, readdirSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createGzip } from 'node:zlib'
import { pipeline } from 'node:stream/promises'

export async function inspector(port) {
  const list = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json())
  const socket = new WebSocket(list[0].webSocketDebuggerUrl), pending = new Map(), listeners = new Map()
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }) })
  let id = 0
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data)
    if (message.id) { const call = pending.get(message.id); if (call) { pending.delete(message.id); clearTimeout(call.timer); message.error ? call.reject(new Error(message.error.message)) : call.resolve(message.result) } }
    else listeners.get(message.method)?.(message.params)
  })
  return {
    send(method, params = {}) { return new Promise((resolve, reject) => { const key = ++id; const timer = setTimeout(() => { pending.delete(key); reject(new Error(`Inspector timeout: ${method}`)) }, 60000); pending.set(key, { resolve, reject, timer }); socket.send(JSON.stringify({ id: key, method, params })) }) },
    on: (event, listener) => listeners.set(event, listener),
    off: event => listeners.delete(event),
    close() { for (const call of pending.values()) { clearTimeout(call.timer); call.reject(new Error('Inspector closed')) }; pending.clear(); listeners.clear(); socket.close() },
  }
}

export async function snapshot(session, file) {
  const gzip = createGzip(), hash = createHash('sha256')
  let rawBytes = 0
  const done = pipeline(gzip, createWriteStream(file))
  const chunk = ({ chunk }) => { rawBytes += Buffer.byteLength(chunk); hash.update(chunk); gzip.write(chunk) }
  session.on('HeapProfiler.addHeapSnapshotChunk', chunk)
  try { await session.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false }) }
  finally { session.off('HeapProfiler.addHeapSnapshotChunk', chunk); gzip.end() }
  await done
  return { file: file.split('/').at(-1), rawBytes, gzipBytes: statSync(file).size, sha256: hash.digest('hex') }
}

/** Linux RSS/fds from the complete descendant tree, including native processes. */
export function processMemory(roots) {
  if (process.platform !== 'linux') throw new Error('Process memory sampler requires Linux /proc; refusing incomplete evidence')
  const rows = execFileSync('ps', ['-eo', 'pid=,ppid=,rss=,comm='], { encoding: 'utf8' }).trim().split('\n').map(line => {
    const [pid, ppid, rss, ...name] = line.trim().split(/\s+/)
    return { pid: +pid, ppid: +ppid, rssBytes: +rss * 1024, name: name.join(' ') }
  })
  const included = new Set(roots)
  for (let changed = true; changed;) { changed = false; for (const row of rows) if (included.has(row.ppid) && !included.has(row.pid)) { included.add(row.pid); changed = true } }
  for(const root of roots) if(!rows.some(row=>row.pid===root && row.rssBytes>0)) throw new Error('Process root missing from memory sample')
  const processes = rows.filter(row => included.has(row.pid)).map(row => {
    let fds = null, privateBytes = null
    try { fds = readdirSync(`/proc/${row.pid}/fd`).length } catch {}
    try { privateBytes = [...readFileSync(`/proc/${row.pid}/smaps_rollup`, 'utf8').matchAll(/^Private_(?:Clean|Dirty):\s+(\d+) kB/gm)].reduce((sum, match) => sum + +match[1] * 1024, 0) } catch {}
    return { ...row, fds, privateBytes }
  })
  return { processes, rssBytes: processes.reduce((sum, row) => sum + row.rssBytes, 0), privateBytes: processes.reduce((sum, row) => sum + (row.privateBytes ?? 0), 0) }
}
