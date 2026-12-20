import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { copyCodevalancheBuildSnapshot } from './codevalanche-desktop-build-copy.mjs'

const schema = 'codevalanche.desktop.build-cache@1'

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function inputKey(repoRoot, inputs) {
  const files = []
  function visit(relative) {
    const absolute = path.join(repoRoot, relative)
    const stat = lstatSync(absolute)
    if (stat.isDirectory()) {
      files.push([relative, 'directory'])
      for (const name of readdirSync(absolute).sort()) visit(path.join(relative, name))
    } else if (stat.isFile()) {
      files.push([relative, digest(readFileSync(absolute))])
    } else {
      throw new Error(`build_cache_input_not_regular: ${relative}`)
    }
  }
  for (const input of [...inputs].sort()) visit(input)
  return digest(JSON.stringify({ schema, node: process.version, platform: process.platform, arch: process.arch, files }))
}

function verifiedCache(cacheRoot, fileName, key) {
  try {
    if (!lstatSync(cacheRoot).isDirectory()) return null
    if (JSON.stringify(readdirSync(cacheRoot).sort()) !== JSON.stringify([fileName, 'receipt.json'].sort())) return null
    const cached = path.join(cacheRoot, fileName)
    const receiptPath = path.join(cacheRoot, 'receipt.json')
    if (!lstatSync(cached).isFile() || !lstatSync(receiptPath).isFile()) return null
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'))
    const bytes = readFileSync(cached)
    if (receipt.schema !== schema || receipt.key !== key || receipt.sha256 !== digest(bytes)) return null
    // Keep the verified bytes if another build replaces the shared cache slot.
    return bytes
  } catch {
    return null
  }
}

function copyOutput(source, output) {
  if (typeof source === 'string' && path.resolve(source) === path.resolve(output)) return
  mkdirSync(path.dirname(output), { recursive: true })
  // Drop an old symlink or hard link before writing a mutable destination.
  rmSync(output, { force: true })
  if (Buffer.isBuffer(source)) writeFileSync(output, source)
  else copyCodevalancheBuildSnapshot(source, output)
}

// Cache only one verified build artifact, independently of its mutable consumers.
// Dependency integrity relies on npm ci plus both root and installed lock inputs.
export async function buildCodevalancheCachedFile({ repoRoot, cacheName, fileName, inputs, output, build }) {
  const key = inputKey(repoRoot, inputs)
  const parent = path.join(repoRoot, '.creator/build-cache')
  const cacheRoot = path.join(parent, cacheName)
  const cached = verifiedCache(cacheRoot, fileName, key)
  if (cached) {
    copyOutput(cached, output)
    return { cacheHit: true }
  }

  mkdirSync(parent, { recursive: true })
  const temporary = mkdtempSync(path.join(parent, `${cacheName}-`))
  try {
    const built = path.join(temporary, fileName)
    await build(built)
    if (!lstatSync(built).isFile() || readdirSync(temporary).length !== 1) {
      throw new Error('build_cache_expected_single_regular_output')
    }
    if (inputKey(repoRoot, inputs) !== key) throw new Error('build_cache_inputs_changed')
    const publication = path.join(temporary, 'snapshot')
    mkdirSync(publication)
    copyCodevalancheBuildSnapshot(built, path.join(publication, fileName))
    const receipt = { schema, key, sha256: digest(readFileSync(built)) }
    writeFileSync(path.join(publication, 'receipt.json'), `${JSON.stringify(receipt)}\n`)
    rmSync(cacheRoot, { recursive: true, force: true })
    try {
      renameSync(publication, cacheRoot)
    } catch (error) {
      // A concurrent publisher may have won the slot. Its receipt is checked
      // on the next use; this invocation still owns its original build output.
      const collision = ['EEXIST', 'ENOTEMPTY'].includes(error.code)
        || (error.code === 'EPERM' && verifiedCache(cacheRoot, fileName, key))
      if (!collision) throw error
    }
    copyOutput(built, output)
    return { cacheHit: false }
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}
