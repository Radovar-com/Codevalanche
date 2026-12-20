import { createHash } from 'node:crypto'
// Each handoff names the accepted integration commit, never a branch tip.
// Compare actual Git objects, including deletions, after conflict resolution.
// A later edit to an approved path requires an explicit replacement in the handoff.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const ledgerPath = 'scripts/release/candidate-repairs.json'
const sha = /^[0-9a-f]{40}$/u
const list = text => text.split('\0').filter(Boolean)
const fail = why => { throw new Error('[candidate-repairs] ' + why) }

export function verifyRepairs(root, head, version, ledger = JSON.parse(readFileSync(path.join(root, ledgerPath), 'utf8'))) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true })
  if (!sha.test(head) || head !== git('rev-parse', 'HEAD').trim()) fail('HEAD mismatch')

  if (ledger.format === 'public-source-v1') {
    if (ledger.version !== version || !/^[a-f0-9]{64}$/.test(ledger.inventory)) fail('invalid public source manifest')
    const rows = execFileSync('git', ['--no-replace-objects','ls-tree','-rz','--full-tree',head], {
      cwd:root, encoding:'utf8', windowsHide:true, maxBuffer:64*1024*1024
    }).split('\0').filter(row => row && row.split('\t')[1] !== ledgerPath)
    if (rows.length !== ledger.files || rows.length < 1 ||
        createHash('sha256').update(rows.join('\0')+'\0').digest('hex') !== ledger.inventory) fail('public source inventory mismatch')
    if (git('status','--porcelain','--untracked-files=no').trim()) fail('modified source')
    return { head, version, edition: 'public-source-v1', paths: rows.length }
  }
  if (ledger.version !== version || !sha.test(ledger.base)) fail('wrong version or base')
  if (!Array.isArray(ledger.repairs) || !ledger.repairs.length) fail('no handoffs')
  git('merge-base', '--is-ancestor', ledger.base, head)
  const ids = new Set()
  const accepted = new Map()
  for (const { id, commit, replaces = [] } of ledger.repairs) {
    if (!id?.trim() || ids.has(id) || !sha.test(commit)) fail('invalid or duplicate handoff ' + id)
    git('merge-base', '--is-ancestor', ledger.base, commit)
    git('merge-base', '--is-ancestor', commit, head)
    const parents = git('rev-list', '--parents', '-1', commit).trim().split(' ')
    if (commit === ledger.base || parents.length !== 2) fail('expected single repair commit ' + id)
    const paths = list(git('diff', '--name-only', '--no-renames', '-z', parents[1], commit, '--'))
    if (!paths.length || paths.includes(ledgerPath)) fail('invalid repair scope ' + id)
    for (const file of paths) {
      const earlier = accepted.get(file)
      if (earlier && !replaces.includes(earlier.id)) fail('overlap ' + earlier.id + ' / ' + id + ' in ' + file)
      accepted.set(file, { id, commit })
    }
    ids.add(id)
  }
  for (const file of list(git('diff', '--name-only', '--no-renames', '-z', ledger.base, head, '--'))) {
    if (file !== ledgerPath && !accepted.has(file)) fail('missing handoff for ' + file)
  }
  const changes = []
  for (const [file, { commit, id }] of accepted) {
    const diff = git('--literal-pathspecs', 'diff', '--name-only', '--no-renames', '-z', commit, head, '--', file)
    if (diff) changes.push(id + ' / ' + file)
  }
  if (changes.length) fail('missing or altered: ' + changes.join(', '))
  return { head, version, repairs: [...ids], paths: accepted.size }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  const version = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version
  console.log(JSON.stringify(verifyRepairs(root, head, version)))
}

// Exercise the real on-disk threshold. A renamed or ignored test must not turn
// a zero-test cargo exit into release evidence.
export function verifyJournalOutput(output) {
  const values = output.match(/\bbudget=(\d+) live_before=(\d+) live_after=(\d+)\b/)
  const limit = 200 * 1024 * 1024
  if (!values || Number(values[1]) !== limit || Number(values[2]) <= limit || Number(values[3]) > limit ||
      !/^test measure_production_archive_budget \.\.\. ok\r?$/m.test(output) ||
      !output.includes('test result: ok. 1 passed; 0 failed; 0 ignored;')) fail('missing J200 result')
  return output.trim()
}


export function checkJournalBudget(root, env) {
  const name = 'measure_production_archive_budget'
  const owned = mkdtempSync(path.join(tmpdir(), 'cv-j200-'))
  try {
    const output = execFileSync('cargo', [
      'test', '--locked', '--release', '-p', 'codevalanche-agent-runtime',
      '--test', 'journal_compaction_diagnostics', '--', '--exact', name, '--show-output', '--format', 'pretty',
    ], {
      cwd: path.join(root, 'desktop', 'native', 'rust'),
      env: { ...env, FN3_TEST_ROOT: owned }, encoding: 'utf8',
      windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
    })
    return verifyJournalOutput(output)
  } finally {
    // Successful probes clean their own data. Keep evidence of failed probes.
    try { rmdirSync(owned) } catch (error) {
      if (error.code !== 'ENOTEMPTY') throw error
      console.warn('[candidate-repairs] J200 evidence retained at', owned)
    }
  }
}
