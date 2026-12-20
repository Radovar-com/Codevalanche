import fs from 'node:fs/promises'
import path from 'node:path'

/** Diagnostic runs only: pause before the Node entrypoint, sample, then resume. */
export function prepareNodeStartupProfile({ port, directory, timeoutMs = 60000 }) {
  let stopped = false
  let socket
  let nextId = 0
  const pending = new Map()
  const connected = (async () => {
    const started = performance.now()
    let target
    while (!stopped && performance.now() - started < timeoutMs) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(500) })
        target = (await response.json())[0]?.webSocketDebuggerUrl
        if (target) break
      } catch { /* The demand host has not started Node yet. */ }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    if (!target || stopped) throw new Error('Node startup inspector was unavailable')
    const url = new URL(target)
    if (url.protocol !== 'ws:' || url.hostname !== '127.0.0.1' || url.port !== String(port)) throw new Error('Unexpected startup inspector target')
    socket = new WebSocket(target)
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true })
      socket.addEventListener('error', () => reject(new Error('Node startup inspector connection failed')), { once: true })
    })
    socket.addEventListener('message', event => {
      const value = JSON.parse(event.data)
      const request = pending.get(value.id)
      if (!request) return
      pending.delete(value.id); clearTimeout(request.timer)
      if (value.error) request.reject(new Error(value.error.message))
      else request.resolve(value.result)
    })
    socket.addEventListener('close', () => {
      for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error('Startup inspector closed')) }
      pending.clear()
    })
    const command = method => new Promise((resolve, reject) => {
      const id = ++nextId
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Startup inspector timed out: ${method}`)) }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      socket.send(JSON.stringify({ id, method }))
    })
    await command('Profiler.enable')
    await command('Profiler.start')
    await command('Runtime.runIfWaitingForDebugger')
    return command
  })()
  void connected.catch(() => {})
  return {
    nodeOptions: `--inspect-brk=127.0.0.1:${port}`,
    async collect() {
      const command = await connected
      const { profile } = await command('Profiler.stop')
      await fs.mkdir(directory, { recursive: true })
      await fs.writeFile(path.join(directory, 'node.cpuprofile'), JSON.stringify(profile))
      socket.close()
    },
    cancel() { stopped = true; socket?.close() },
  }
}
