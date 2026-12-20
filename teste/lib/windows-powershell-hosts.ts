import fs from 'node:fs'
import path from 'node:path'
import { isTestProfileName } from './playlist.mjs'
import { createHash } from 'node:crypto'

/** Test tools are registered explicitly; Scheduler need not inherit Codex's PATH. */
export function resolvePowerShellHost(major: 5 | 7, env: NodeJS.ProcessEnv = process.env, profileRoot = env.PLAYLIST_PROFILE_ROOT): string {
  const name = major === 5 ? 'powershell.exe' : 'pwsh.exe'
  const candidates: { file: string; sha256?: string }[] = []
  if (major === 5 && env.SystemRoot) candidates.push({ file: path.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', name) })
  if (major === 7) {
    for (const root of [env.ProgramW6432, env.ProgramFiles].filter((value): value is string => Boolean(value))) candidates.push({ file: path.join(root, 'PowerShell', '7', name) })
    if (profileRoot) {
      const root = path.resolve(profileRoot)
      if (!isTestProfileName(path.basename(root))) throw Error('Profil de instrumente invalid.')
      const registry = path.join(root, 'control', 'test-tools.json')
      if (fs.existsSync(registry)) {
        if (fs.lstatSync(registry).isSymbolicLink()) throw Error('Registrul instrumentelor nu poate fi o legătură.')
        const tools = JSON.parse(fs.readFileSync(registry, 'utf8'))
        if (tools.schema !== 'playlist.test-tools.v1') throw Error('Registrul instrumentelor este invalid.')
        if (tools.powershell7) candidates.push(tools.powershell7)
      }
    }
  }
  for (const directory of (env.PATH ?? env.Path ?? '').split(path.delimiter)) if (directory) candidates.push({ file: path.join(directory, name) })
  for (const candidate of candidates) {
    if (!path.isAbsolute(candidate.file) || path.basename(candidate.file).toLowerCase() !== name || !fs.existsSync(candidate.file)) continue
    if (candidate.sha256 && createHash('sha256').update(fs.readFileSync(candidate.file)).digest('hex') !== candidate.sha256) throw Error('Instrumentul PowerShell înregistrat s-a schimbat.')
    return candidate.file
  }
  throw Error(`PowerShell ${major} nu este disponibil ca instrument instalat sau înregistrat.`)
}
