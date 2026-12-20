import { execFileSync } from 'node:child_process'

// Keep the two sides of a rename and include additions outside the index.
// A direct diff against the base loses staged edits undone only in the worktree.
export function readChanges(root, revision) {
  const git = (...args) => execFileSync('git', args, {
    cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 28,
    stdio: ['ignore','pipe','pipe'],
  })
  let base = 'HEAD'
  const changed = new Set()
  if (revision && revision !== 'HEAD') {
    try {
      base = git('merge-base','--',revision + '^{commit}','HEAD').trim()
    } catch (error) {
      throw new Error('Cannot determine merge-base for ' + revision, { cause: error })
    }
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(base)) throw new Error('Invalid merge-base')
    for (const f of git('diff','--name-only','--no-renames','-z',base,'HEAD','--').split('\0')) {
      if (f) changed.add(f)
    }
  }
  const status = git('--no-optional-locks','status','--porcelain=v1','--no-renames','--untracked-files=all','-z')
  for (const row of status.split('\0')) {
    if (!row) continue
    const code = row.slice(0,2)
    if (code.includes('U') || code === 'AA' || code === 'DD') throw new Error('Unmerged input: ' + row.slice(3))
    changed.add(row.slice(3))
  }
  return { base, files: [...changed].sort() }
}
