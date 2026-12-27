import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { cutInstallerPart, describeInstallerFiles, INSTALLER_FILES_SCHEMA } from '../../scripts/prepare-small-update-parts.mjs'

const script = 'scripts/prepare-small-update-parts.mjs'
const scratch = async run => {
  const root = await mkdtemp(path.join(tmpdir(), 'installer-files-'))
  try { await run(root) } finally { await rm(root, { recursive: true, force: true }) }
}
/** The bytes `noise` makes in desktop/domains/updates/tests/small_updates.rs. */
function noise(seed, length) {
  const out = Buffer.allocUnsafe(length)
  let state = seed >>> 0
  for (let index = 0; index < length; index++) {
    state = (state ^ (state << 13)) >>> 0
    state = (state ^ (state >>> 17)) >>> 0
    state = (state ^ (state << 5)) >>> 0
    out[index] = state >>> 24
  }
  return out
}
const vectorInput = () => Buffer.concat([noise(1, 3_000_000), noise(4, 500_123), noise(2, 3_000_000)])

test('the part list is opt-in, unsigned, bound to the exact bytes and never overwritten', () => scratch(async root => {
  const installer = path.join(root, 'Setup.exe'), out = path.join(root, 'list.json')
  const bytes = vectorInput()
  await writeFile(installer, bytes)
  const run = args => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
  assert.notEqual(run([installer, out]).status, 0)
  assert.deepEqual(await readdir(root), ['Setup.exe'])
  const result = run(['--prototype', installer, out])
  assert.equal(result.status, 0, result.stderr)
  const text = await readFile(out, 'utf8'), list = JSON.parse(text)
  assert.deepEqual(Object.keys(list), ['sizeBytes', 'sha512', 'installerFiles'])
  assert.equal(list.sizeBytes, bytes.length)
  assert.equal(list.sha512, createHash('sha512').update(bytes).digest('base64'))
  assert.equal(list.installerFiles.schema, INSTALLER_FILES_SCHEMA)
  let at = 0
  for (const [size, hash] of list.installerFiles.parts) {
    assert.equal(hash, createHash('sha256').update(bytes.subarray(at, at += size)).digest('base64'))
  }
  assert.equal(at, bytes.length)
  assert.notEqual(run(['--prototype', installer, out]).status, 0)
  assert.equal(await readFile(out, 'utf8'), text)
}))

test('the cutting rule is the one the app uses', () => scratch(async root => {
  const vector = JSON.parse(await readFile('tests/fixtures/installer-files-cut.json', 'utf8'))
  const installer = path.join(root, 'Setup.exe')
  await writeFile(installer, vectorInput())
  const { installerFiles } = await describeInstallerFiles(installer)
  assert.deepEqual(installerFiles.parts.map(([size]) => size), vector.lengths)
  assert.equal(cutInstallerPart(Buffer.alloc(10)), 10)
}))

test('a change early in the installer leaves the later parts identical', () => scratch(async root => {
  const list = async bytes => {
    const file = path.join(root, `${bytes.length}.exe`)
    await writeFile(file, bytes)
    return (await describeInstallerFiles(file)).installerFiles.parts.map(([, hash]) => hash)
  }
  const old = new Set(await list(Buffer.concat([noise(3, 100_000), noise(2, 6_000_000)])))
  const next = await list(Buffer.concat([noise(5, 123_457), noise(2, 6_000_000)]))
  assert.ok(next.filter(hash => !old.has(hash)).length <= 3)
}))

test('an empty installer is refused', () => scratch(async root => {
  const installer = path.join(root, 'large.exe')
  await writeFile(installer, '')

  await assert.rejects(describeInstallerFiles(installer), /installer_files_input_invalid/u)
}))
