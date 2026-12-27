import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const k1Title = 'K1 · cinci fișiere schimbate: diferențele stau închise (Codex)'
export const k1Steps = ['Ai un proiect deschis, cu agentul ales', 'Ceri agentului cinci fișiere noi'] as const
export const k1Files = ['unu.txt', 'doi.txt', 'trei.txt', 'patru.txt', 'cinci.txt'] as const
export const k1CaptureName = 'K1-cinci-fisiere-inchise'
export const k1ResponseId = (runId: string) => 'message:desktop-run-assistant:' + runId

export const k2Title = 'K2 · Git și Browser se încarcă'
export const k2Branch = 'k2-local'
export const k2CaptureNames = { git: 'K2-git', browser: 'K2-browser' }

const sourceRoot = fileURLToPath(new URL('../..', import.meta.url))
const fullCommit = /^[0-9a-f]{40}$/u

function git(root: string, args: string[]) {
  return spawnSync('git', ['--no-optional-locks', '--no-replace-objects', ...args], {
    cwd: root, encoding: 'utf8', windowsHide: true,
  })
}

export function captureCheckoutStamp(root = sourceRoot) {
  const read = (...args: string[]) => {
    const result = git(root, args)
    assert(result.status === 0, 'capture_checkout_unavailable')
    return result.stdout.trim()
  }
  const top = read('rev-parse', '--show-toplevel')
  assert(path.relative(realpathSync(root), realpathSync(top)) === '', 'capture_checkout_root_mismatch')
  const commit = read('rev-parse', 'HEAD')
  assert(fullCommit.test(commit), 'capture_checkout_unavailable')
  assert(read('status', '--porcelain=v1', '--untracked-files=all') === '', 'capture_checkout_dirty')
  assert(read('rev-parse', 'HEAD') === commit, 'capture_checkout_changed')
  return { commit, clean: true, checkedAt: Date.now() }
}

// The first commit of this repository. It already holds the K1, K2, K3 and K4 witnesses in their
// final form, so a revision that descends from it was captured by them.
const firstPublicSource = 'e65b25110b44da4cba78317262b752216a9bf334'

export function isTrustedCaptureRevision(commit: string) {
  return fullCommit.test(commit) && git(sourceRoot, ['merge-base', '--is-ancestor', firstPublicSource, commit]).status === 0
}

export function capturePngReceipt(name: string, bytes: Buffer) {
  return { file: `capturi-maintainer/${name}.png`, sha256: createHash('sha256').update(bytes).digest('hex') }
}
