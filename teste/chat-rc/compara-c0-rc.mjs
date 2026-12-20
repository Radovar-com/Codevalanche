// Compare the protected composer states from two Windows chat runs.
import { readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'

const phases = ['1-gol','2-text','3-golit']
const states = (surface, modes) => modes.flatMap(mode => phases.map(phase => surface + '/' + mode + '-' + phase))
const expected = new Set([
  ...states('chat',['repaus','lucru']),
  ...['normal','ingust','maximizat'].flatMap(width => [
    ...states('coordonator-' + width,['repaus']),
    ...states('worker-' + width,['repaus','lucru']),
    'coordonator-langa-panou-' + width + '/repaus-0',
  ]),
  ...states('coordonator-normal',['lucru']),
])
const pngSignature = Buffer.from([137,80,78,71,13,10,26,10])
const box = entry => entry && ['x','y','w','h'].every(key => Number.isFinite(entry[key]))
const action = entry => box(entry) && entry.w > 0 && entry.h > 0 && typeof entry.nume === 'string' && typeof entry.dezactivat === 'boolean'

function readCapture(root, named, captures) {
  if (typeof named !== 'string' || path.extname(named).toLowerCase() !== '.png') throw new Error('dovadă PNG lipsă')
  const filename = realpathSync(path.resolve(root,named))
  const relative = path.relative(root,filename)
  if (relative.startsWith('..') || path.isAbsolute(relative) || captures.has(filename)) throw new Error('captură reutilizată sau în afara rulării')
  const bytes = readFileSync(filename)
  if (bytes.length < 45 || !bytes.subarray(0,8).equals(pngSignature) || bytes.toString('ascii',12,16) !== 'IHDR' ||
      !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20) || bytes.toString('ascii',bytes.length - 8,bytes.length - 4) !== 'IEND') {
    throw new Error('captură PNG invalidă')
  }
  captures.add(filename)
}

function readRows(directory) {
  const root = realpathSync(directory)
  const rows = new Map(), captures = new Set()
  for (const [index,line] of readFileSync(path.join(root,'c0.jsonl'),'utf8').split(/\r?\n/u).entries()) {
    if (!line.trim()) continue
    const row = JSON.parse(line)
    const key = row.suprafata + '/' + row.stare
    if (!expected.has(key) || rows.has(key)) throw new Error('stare neașteptată sau dublată la linia ' + (index + 1) + ' (' + key + ')')
    const expectedArea = row.suprafata.startsWith('worker-') ? 'panou' : 'principal'
    if (row.zona !== expectedArea || typeof row.valoare !== 'string' || typeof row.focusInComposer !== 'boolean' ||
        !Number.isFinite(row.latimeFereastra) || row.latimeFereastra <= 0 ||
        !Array.isArray(row.send) || !row.send.every(action) || !Array.isArray(row.stop) || !row.stop.every(action) ||
        !Array.isArray(row.permisiuni) || !row.permisiuni.every(p => box(p) && typeof p.vizibil === 'boolean' && typeof p.text === 'string')) {
      throw new Error('date despre composer incomplete pentru ' + key)
    }
    readCapture(root,row.captura,captures)
    rows.set(key,row)
  }
  const missing = [...expected].filter(key => !rows.has(key))
  if (missing.length) throw new Error('stări lipsă (' + missing.length + '): ' + missing.join(', '))
  return rows
}

const measure = item => [item.nume,item.x,item.y,item.w,item.h,item.dezactivat]
const shape = row => JSON.stringify({
  zona:row.zona, latime:row.latimeFereastra, focus:row.focusInComposer, valoare:row.valoare,
  send:row.send.map(measure), stop:row.stop.map(measure),
  permisiuni:row.permisiuni.map(p => [p.vizibil,p.text,p.mod,p.x,p.y,p.w,p.h]),
})
function contract(key,row) {
  if (key.endsWith('/repaus-0')) return null
  if (!key.includes('/lucru-')) return row.stop.length === 0 ? null : 'Stop vizibil în repaus'
  if (/-(1-gol|3-golit)$/u.test(key)) {
    return row.stop.length === 1 && row.send.length === 0 ? null : 'câmp gol: ' + row.stop.length + ' Stop, ' + row.send.length + ' Send'
  }
  return row.send.length === 1 && row.stop.length === 0 ? null : 'cu text: ' + row.send.length + ' Send, ' + row.stop.length + ' Stop'
}

try {
  const [base,candidate] = process.argv.slice(2).map(readRows)
  const diferente = [], abateriDejaPeBaza = [], abateriNoiPeCandidat = []
  for (const key of expected) {
    const b = base.get(key), c = candidate.get(key)
    const fb = shape(b), fc = shape(c)
    if (fb !== fc) diferente.push({cheie:key,baza:fb,candidat:fc})
    const stripBase = contract(key,b), stripCandidate = contract(key,c)
    if (stripBase && stripBase === stripCandidate) abateriDejaPeBaza.push({cheie:key,abatere:stripBase})
    else if (stripCandidate) abateriNoiPeCandidat.push({cheie:key,abatere:stripCandidate})
  }
  const ok = diferente.length === 0
  console.log(JSON.stringify({ok,comparate:expected.size,diferente,abateriDejaPeBaza,abateriNoiPeCandidat},null,2))
  process.exitCode = ok ? 0 : 1
} catch (error) {
  console.log(JSON.stringify({ok:false,comparate:0,motiv:error.message}))
  process.exitCode = 2
}
