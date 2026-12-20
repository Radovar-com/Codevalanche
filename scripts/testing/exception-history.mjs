import { spawnSync } from 'node:child_process'

export function exceptionHistory(root, initial) {
  let allowed = initial, verified = false
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout?.trim()
  const history = spawnSync('git', ['log', '--format=%H', '--', 'scripts/testing/organization-exceptions.json'], { cwd: root, encoding: 'utf8' })
  const commits = history.status === 0 ? history.stdout.trim().split(/\s+/u).filter(Boolean) : []
  for (const reference of new Set(['origin/main', 'HEAD', 'HEAD^', ...commits])) {
    const result = spawnSync('git', ['show', `${reference}:scripts/testing/organization-exceptions.json`], { cwd: root, encoding: 'utf8' })
    if (result.status !== 0) continue
    const previous = new Set(JSON.parse(result.stdout))
    allowed = allowed.filter(id => previous.has(id))
    if (reference !== 'HEAD' && reference !== head) verified = true
  }
  return { allowed, verified }
}
