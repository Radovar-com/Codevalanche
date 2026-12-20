import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { parsePlaylist } from './playlist.mjs'

const MAX_MS = 24 * 60 * 60 * 1000
const entryFields = ['id', 'startedAt', 'expiresAt', 'reason', 'evidence']
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const exactFields = (value, fields) => isRecord(value)
  && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field))
const readable = value => typeof value === 'string' && value.length > 0
  && value === value.trim() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)

function parseRegistryJson(text) {
  if (typeof text !== 'string') throw new TypeError('CARANTINA cere text JSON.')
  let document
  try {
    document = JSON.parse(text)
  } catch {
    throw new SyntaxError('CARANTINA conține JSON invalid.')
  }

  // JSON.parse has already validated the grammar. Scan strings as whole tokens
  // so repeated object keys cannot silently hide an earlier value.
  const objects = []
  for (const [token, key, colon] of text.matchAll(/("(?:[^"\\]|\\[\s\S])*")\s*(:)?|[{}]/gu)) {
    if (token === '{') objects.push(new Set())
    else if (token === '}') objects.pop()
    else if (colon) {
      const keys = objects.at(-1)
      const name = JSON.parse(key)
      if (keys.has(name)) throw new SyntaxError('CARANTINA conține o cheie JSON duplicată.')
      keys.add(name)
    }
  }
  return document
}

function utcMillis(value, context) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(value)) {
    const millis = Date.parse(value)
    if (Number.isFinite(millis)) {
      const canonical = new Date(millis).toISOString()
      if (value === canonical || value === canonical.replace(/\.000Z$/u, 'Z')) return millis
    }
  }
  throw new Error(context + ' trebuie să fie o dată ISO validă în UTC (Z).')
}

export function parseCarantina(text) {
  const document = parseRegistryJson(text)
  if (!exactFields(document, ['schemaVersion', 'entries']) || document.schemaVersion !== 1 || !Array.isArray(document.entries)) {
    throw new Error('CARANTINA cere schemaVersion 1 și lista entries.')
  }

  const seen = new Set()
  for (const [index, entry] of document.entries.entries()) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || !/^T(?!000$)\d{3,}$/u.test(entry.id)) {
      throw new Error('CARANTINA are un cod invalid la intrarea ' + (index + 1) + '.')
    }
    const id = entry.id
    if (seen.has(id)) throw new Error(id + ' este duplicat în CARANTINA.')
    seen.add(id)
    if (!readable(entry.reason)) throw new Error(id + ' cere un motiv explicit.')
    const evidence = entry.evidence
    if (!exactFields(evidence, ['passed', 'failed']) || !readable(evidence.passed) || !readable(evidence.failed)
      || evidence.passed === evidence.failed) {
      throw new Error(id + ' cere referințe distincte de dovadă pentru PASS și FAIL.')
    }
    if (!exactFields(entry, entryFields)) throw new Error(id + ' are câmpuri lipsă sau necunoscute în CARANTINA.')
    const start = utcMillis(entry.startedAt, id + ' startedAt')
    const end = utcMillis(entry.expiresAt, id + ' expiresAt')
    if (end <= start || end - start > MAX_MS) throw new Error(id + ' cere o fereastră pozitivă de cel mult 24 h.')
  }
  return document.entries
}

// Metadata only. A caller can attach it to its existing result by test ID.
export function verificaCarantina(text, playlistMarkdown, { now = Date.now() } = {}) {
  if (!Number.isSafeInteger(now)) throw new Error('Ceasul verificării CARANTINA este invalid.')
  const entries = parseCarantina(text)
  const known = new Set(parsePlaylist(playlistMarkdown).map(row => row.id))
  for (const entry of entries) {
    if (!known.has(entry.id)) throw new Error(entry.id + ' nu există în PLAYLIST.')
    if (Date.parse(entry.startedAt) > now) throw new Error(entry.id + ' începe carantina în viitor.')
    if (Date.parse(entry.expiresAt) <= now) throw new Error(entry.id + ' are termenul de carantină expirat.')
  }
  return new Map(entries.map(entry => [entry.id, entry]))
}

export function readRunQuarantine(startedAt) {
  const at = Date.parse(startedAt)
  if (!Number.isFinite(at)) return { entries: [], warnings: [] }
  try {
    const entries = parseCarantina(readFileSync(new URL('../CARANTINA.json', import.meta.url), 'utf8'))
      .filter(entry => Date.parse(entry.startedAt) <= at && at < Date.parse(entry.expiresAt))
    return { entries, warnings: [] }
  } catch {
    return { entries: [], warnings: ['Registrul de carantină nu a putut fi citit. Verdictele rămân cele ale probelor.'] }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: { registru: { type: 'string' }, playlist: { type: 'string' } } })
    const text = readFileSync(values.registru ?? new URL('../CARANTINA.json', import.meta.url), 'utf8')
    const playlist = readFileSync(values.playlist ?? new URL('../PLAYLIST.md', import.meta.url), 'utf8')
    const active = verificaCarantina(text, playlist)
    console.log('Carantină validă. Probe active în registru: ' + active.size + '.')
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
