import fs from 'node:fs/promises'
import { constants } from 'node:fs'
import path from 'node:path'
import { assertPlainPath } from './report-files.mjs'

const OWNER_SCHEMA = 'CODEVALANCHE_PLAYLIST_REPORT_OWNER_V1'
const OWNER_FILE = '.playlist-run.json'

async function claimDirectory(directory, runId) {
  await assertPlainPath(directory)
  await fs.mkdir(directory, { recursive: true })
  const marker = await assertPlainPath(path.join(directory, OWNER_FILE))
  try {
    const owner = JSON.parse(await fs.readFile(marker, 'utf8'))
    if (owner.schema !== OWNER_SCHEMA || owner.runId !== runId) throw new Error('Raportul aparține altei rulări și a fost păstrat.')
    return
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  if ((await fs.readdir(directory)).length) throw new Error('Folderul raportului conține deja alte dovezi și a fost păstrat.')
  const handle = await fs.open(marker, 'wx')
  try { await handle.writeFile(JSON.stringify({ schema: OWNER_SCHEMA, runId }) + '\n'); await handle.sync() }
  finally { await handle.close() }
}

async function copyPublished(source, destination, replace = false) {
  await assertPlainPath(source)
  await assertPlainPath(destination)
  const metadata = await fs.stat(source)
  if (!metadata.isFile()) throw new Error('Dovada publicată nu este un fișier obișnuit.')
  if (!replace) {
    try {
      const existing = await fs.stat(destination)
      if (!existing.isFile() || existing.size !== metadata.size) throw new Error('O dovadă publicată anterior nu poate fi înlocuită.')
      return
    } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  await fs.copyFile(source, destination, replace ? 0 : constants.COPYFILE_EXCL)
}

/**
 * Publish only this run. No temporary files or deletion outside the profile.
 * @param {any} run
 * @param {{destination?:string,checkpoint?:string}} options
 */
export async function publishRunReport(run, { destination = process.env.PLAYLIST_REPORT_DIR, checkpoint } = {}) {
  if (!destination) return
  const output = path.resolve(destination)
  const source = path.resolve(run.report)
  if (output.toLowerCase() === source.toLowerCase() || output.toLowerCase().startsWith(source.toLowerCase() + path.sep)) throw new Error('Exportul nu poate fi în interiorul raportului temporar.')
  await claimDirectory(output, run.runId)
  // Copy immutable artifacts first. Previously published videos/traces are not
  // recopied for every test. Only this run's JSON/RO overview are mutable.
  const queue = [source]
  while (queue.length) {
    const directory = queue.pop()
    await assertPlainPath(directory)
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name.endsWith('.tmp')) continue
      const file = path.join(directory, entry.name)
      await assertPlainPath(file)
      const relative = path.relative(source, file)
      if (['rezultat.json', 'raport.html'].includes(relative)) continue
      const target = path.join(output, relative)
      await assertPlainPath(target)
      if (entry.isDirectory()) { await fs.mkdir(target, { recursive: true }); queue.push(file) }
      else await copyPublished(file, target)
    }
  }
  if (checkpoint) {
    if (!/^[0-9]{4}-T[0-9]{3,}$/u.test(checkpoint)) throw new Error('Identificator de progres invalid.')
    const progress = await assertPlainPath(path.join(output, 'progres'))
    await fs.mkdir(progress, { recursive: true })
    await copyPublished(path.join(source, 'rezultat.json'), path.join(progress, `${checkpoint}.json`))
  }
  await copyPublished(path.join(source, 'raport.html'), path.join(output, 'raport.html'), true)
  // Machine-readable completion is published last, after its evidence exists.
  await copyPublished(path.join(source, 'rezultat.json'), path.join(output, 'rezultat.json'), true)
  const handle = await fs.open(path.join(output, 'rezultat.json'), 'r+')
  try { await handle.sync() } finally { await handle.close() }
}
