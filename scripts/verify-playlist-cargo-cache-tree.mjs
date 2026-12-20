import { lstatSync, readdirSync } from 'node:fs'
import path from 'node:path'

function verify(root) {
  const rootInfo = lstatSync(root, { bigint: true })
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('cache root')
  const pending = [root]
  const linkedFiles = new Map()
  let entries = 0
  while (pending.length) {
    const directory = pending.pop()
    for (const name of readdirSync(directory)) {
      if (++entries > 2_000_000) throw new Error('entry limit')
      const candidate = path.join(directory, name)
      const info = lstatSync(candidate, { bigint: true })
      if (info.isSymbolicLink() || info.dev !== rootInfo.dev) throw new Error('redirection')
      if (info.isDirectory()) {
        pending.push(candidate)
        continue
      }
      if (!info.isFile() || info.nlink < 1n) throw new Error('unknown file links')
      if (info.nlink === 1n) continue
      if (info.ino < 1n) throw new Error('unknown file identity')
      const identity = `${info.dev}:${info.ino}`
      const group = linkedFiles.get(identity)
      if (group) {
        if (group.total !== info.nlink) throw new Error('link count changed')
        group.seen++
      } else {
        linkedFiles.set(identity, { total: info.nlink, seen: 1n })
      }
    }
  }
  for (const { total, seen } of linkedFiles.values()) {
    if (total !== seen) throw new Error('external hardlink')
  }
}

try {
  verify(process.argv[2])
} catch {
  console.error('playlist_cargo_cache_links_unproved')
  process.exitCode = 1
}
