// L8 - preload that mutates the TEXT returned by fs reads of selected files (for tests that read product source text).
// Env: L8_FS_MUTATIONS = JSON array of { file: "<repo-relative suffix>", find, replace, all? }.
// A mutation that does not match throws, so a stale mutation can never look like a surviving one.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'

const mutations = JSON.parse(process.env.L8_FS_MUTATIONS || '[]')

function mutate(file, value) {
  if (mutations.length === 0) return value
  const norm = String(file).replace(/\\/g, '/')
  let text = null
  for (const [index, m] of mutations.entries()) {
    if (!norm.endsWith(m.file)) continue
    if (text === null) text = typeof value === 'string' ? value : Buffer.from(value).toString('utf8')
    if (!text.includes(m.find)) throw new Error(`L8 fs-mutation #${index} did not match in ${m.file}`)
    text = m.all ? text.split(m.find).join(m.replace) : text.replace(m.find, () => m.replace)
    process.stderr.write(`[L8-fs-mutation] applied #${index} to ${m.file}\n`)
  }
  return text === null ? value : text
}

const readFileSync = fs.readFileSync
fs.readFileSync = function (file, options) {
  const result = readFileSync.call(this, file, options)
  if (typeof file !== 'string' && !(file instanceof URL)) return result
  const asString = file instanceof URL ? file.pathname : file
  if (typeof result === 'string') return mutate(asString, result)
  return result
}
const readFile = fsp.readFile
fsp.readFile = async function (file, options) {
  const result = await readFile.call(this, file, options)
  if (typeof file !== 'string' && !(file instanceof URL)) return result
  const asString = file instanceof URL ? file.pathname : file
  if (typeof result === 'string') return mutate(asString, result)
  return result
}
syncBuiltinESMExports()
