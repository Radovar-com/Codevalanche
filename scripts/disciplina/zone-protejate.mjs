#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { zoneAtinse } from './predare.mjs'

const POLITICA = 'config/protected-zones.json'
const TRAILER = 'Aprobare-Maintainer'
const SCUTIRI = 'config/zone-protejate-scutiri.json'
const ZONA_POLITICA = { id: 'reguli-zone-protejate', cai: [POLITICA, SCUTIRI] }
const linii = text => text.trim().split(/\r?\n/u).filter(Boolean)
const cai = text => text.split('\0').filter(Boolean)

function citeste(text) {
  const { schemaVersion, zone } = JSON.parse(text)
  if (schemaVersion !== 1 || !Array.isArray(zone) || !zone.length) throw new Error('configurația zonelor este invalidă')
  const nume = new Set([ZONA_POLITICA.id])
  for (const { id, cai: sabloane } of zone) {
    if (typeof id !== 'string' || !/^[a-z0-9-]+$/u.test(id) || nume.has(id) || !Array.isArray(sabloane) || !sabloane.length
      || sabloane.some(sablon => typeof sablon !== 'string' || !sablon || sablon.startsWith('/') || sablon.includes('\\')
        || sablon.split('/').includes('..'))) throw new Error('zonă protejată invalidă sau duplicată')
    nume.add(id)
  }
  return zone
}

/** Zone cu câmpuri libere: { cale: [câmpuri de nivel superior] }; doar acele câmpuri se pot schimba fără aprobare. */
function campuriLibere(text) {
  const libere = new Map()
  for (const { id, cai: sabloane, campuriLibere: campuri } of JSON.parse(text).zone) {
    if (campuri === undefined) continue
    if (!campuri || typeof campuri !== 'object' || Array.isArray(campuri)) throw new Error(`câmpurile libere ale zonei ${id} sunt invalide`)
    for (const [fisier, nume] of Object.entries(campuri)) {
      if (!sabloane.includes(fisier) || !Array.isArray(nume) || !nume.length || nume.some(c => typeof c !== 'string' || !c)) throw new Error(`câmpurile libere ale zonei ${id} sunt invalide`)
      libere.set(fisier, nume)
    }
  }
  return libere
}

/** Lista aprobată a commiturilor vechi: revizii exacte (40 de caractere) și zonele pentru care au fost iertate. */
function citesteScutiri(text) {
  const { schemaVersion, aprobare, commituri } = JSON.parse(text)
  if (schemaVersion !== 1 || typeof aprobare !== 'string' || !aprobare.trim() || !Array.isArray(commituri)) throw new Error('lista de scutiri a zonelor este invalidă')
  const scutiri = new Map()
  for (const { rev, zone } of commituri) {
    if (typeof rev !== 'string' || !/^[0-9a-f]{40}$/u.test(rev) || scutiri.has(rev) || !Array.isArray(zone) || !zone.length
      || zone.some(z => typeof z !== 'string' || !/^[a-z0-9-]+$/u.test(z))) throw new Error('scutire invalidă: se cere o revizie exactă și zonele ei')
    scutiri.set(rev, new Set(zone))
  }
  return scutiri
}

const fara = (obiect, campuri) => Object.fromEntries(Object.entries(obiect).filter(([c]) => !campuri.includes(c)))
const egale = (a, b) => JSON.stringify(a) === JSON.stringify(b)
/** Adevărat când fișierul JSON diferă de versiunea de comparat doar prin câmpurile libere. */
function doarCampuriLibere(vechi, nou, campuri) {
  try {
    const v = JSON.parse(vechi), n = JSON.parse(nou)
    if (!v || !n || Array.isArray(v) || Array.isArray(n) || typeof v !== 'object' || typeof n !== 'object') return false
    return egale(fara(v, campuri), fara(n, campuri))
  } catch { return false }
}

function combineZone(politici) {
  const zone = new Map()
  for (const { id, cai } of politici.flat()) zone.set(id, [...new Set([...(zone.get(id) ?? []), ...cai])])
  return [...zone].map(([id, cai]) => ({ id, cai }))
}

function bloburiPolitica(git, revizii) {
  const bloburi = new Map()
  const unice = [...new Set(revizii)]
  for (let i = 0; i < unice.length; i += 512) {
    const lot = unice.slice(i, i + 512)
    const cereri = lot.map(rev => rev + ':' + POLITICA)
    const raspuns = linii(git(['cat-file', '--batch-check=%(objectname) %(objecttype)'], cereri.join('\n') + '\n'))
    if (raspuns.length !== cereri.length) throw new Error('răspuns Git incomplet pentru politica zonelor')
    for (const [j, linie] of raspuns.entries()) {
      if (linie === cereri[j] + ' missing') continue
      const obiect = /^([0-9a-f]{40}|[0-9a-f]{64}) (blob|tree|commit|tag)$/u.exec(linie)
      if (!obiect) throw new Error('răspuns Git invalid pentru politica zonelor')
      if (obiect[2] === 'blob') bloburi.set(lot[j], obiect[1])
    }
  }
  return bloburi
}

function main(argv) {
  const indexRepo = argv.indexOf('--repo')
  const repo = path.resolve(indexRepo === -1 ? fileURLToPath(new URL('../..', import.meta.url)) : argv[indexRepo + 1])
  const git = (args, input) => execFileSync('git', args, {
    cwd: repo, encoding: 'utf8', input, maxBuffer: 16 << 20, stdio: ['pipe', 'pipe', 'pipe'],
  })
  const mostenire = linii(git(['log', '--reverse', '--first-parent', '--full-history', '--diff-merges=first-parent',
    '--diff-filter=A', '--format=%H', 'HEAD', '--', POLITICA]))[0]
  if (!mostenire) throw new Error('commitul care pornește politica zonelor lipsește')
  // In the public repository the policy arrives with the root commit (the initial source release), which has no
  // parent: that commit is the starting state, and only the commits after it are judged.
  const parinteMostenire = git(['rev-list', '--parents', '-n', '1', mostenire]).trim().split(' ')[1]
  const baza = parinteMostenire ?? mostenire
  const revizii = linii(git(['rev-list', '--parents', '--reverse', '--topo-order', baza + '..HEAD']))
    .map(linie => linie.split(' '))
  const bloburi = bloburiPolitica(git, ['HEAD', mostenire, ...revizii.flat()])
  const citite = new Map()
  const citestePolitica = (rev, fallback) => {
    const blob = bloburi.get(rev)
    if (blob) {
      if (!citite.has(blob)) citite.set(blob, citeste(git(['show', rev + ':' + POLITICA])))
      return citite.get(blob)
    }
    // The original tree probe distinguishes a missing policy from a missing revision.
    if (fallback && !git(['ls-tree', rev, '--', POLITICA]).trim()) return fallback
    return citeste(git(['show', rev + ':' + POLITICA]))
  }
  const activa = citestePolitica('HEAD')
  const libere = campuriLibere(git(['show', 'HEAD:' + POLITICA]))
  const scutiri = existsSync(path.join(repo, SCUTIRI)) ? citesteScutiri(readFileSync(path.join(repo, SCUTIRI), 'utf8')) : new Map()
  const continut = (rev, fisier) => { try { return git(['show', rev + ':' + fisier]) } catch { return null } }
  const initiala = citestePolitica(mostenire)
  const politici = new Map([[mostenire, initiala]])
  const politicaLa = rev => {
    if (!politici.has(rev)) politici.set(rev, citestePolitica(rev, initiala))
    return politici.get(rev)
  }

  let aprobate = 0
  let refuzate = 0
  let scutite = 0
  for (const [rev, ...parinti] of revizii) {
    const schimbate = new Set(cai(git(['diff-tree', '--no-commit-id', '--no-renames', '--root', '-r',
      ...(parinti.length > 1 ? ['-c'] : []), '--name-only', '-z', rev])))
    for (const fisier of [...schimbate]) {
      const campuri = libere.get(fisier)
      if (!campuri || !parinti.length) continue
      const nou = continut(rev, fisier)
      if (nou !== null && parinti.every(parinte => { const vechi = continut(parinte, fisier); return vechi !== null && doarCampuriLibere(vechi, nou, campuri) })) schimbate.delete(fisier)
    }
    const zonaPolitica = rev === mostenire ? [] : [ZONA_POLITICA]
    const zone = combineZone([politicaLa(rev), ...parinti.map(politicaLa), zonaPolitica])
    const atinse = zoneAtinse([...schimbate], zone)
    if (!atinse.length) continue
    const mesaj = git(['show', '-s', '--format=%B', rev])
    const aprobari = new Set(linii(git(['interpret-trailers', '--parse'], mesaj)))
    for (const { zona, cai } of atinse) {
      const semn = `${TRAILER}: ${zona.id}`
      if (aprobari.has(semn)) aprobate++
      else if (scutiri.get(rev)?.has(zona.id)) scutite++
      else {
        refuzate++
        console.error(`OPRIT: ${rev.slice(0, 12)} · ${zona.id} · lipsește ${semn} · ${cai[0]}`)
      }
    }
  }

  const nesalvate = new Set([
    ...cai(git(['diff', '--no-renames', '--name-only', '-z', 'HEAD', '--'])),
    ...cai(git(['ls-files', '--others', '--exclude-standard', '-z'])),
  ])
  for (const fisier of [...nesalvate]) {
    const campuri = libere.get(fisier)
    const vechi = campuri ? continut('HEAD', fisier) : null
    if (vechi !== null && existsSync(path.join(repo, fisier)) && doarCampuriLibere(vechi, readFileSync(path.join(repo, fisier), 'utf8'), campuri)) nesalvate.delete(fisier)
  }
  for (const { zona, cai } of zoneAtinse([...nesalvate], [...activa, ZONA_POLITICA])) {
    refuzate++
    console.error(`OPRIT: arbore cu modificări necomise · ${zona.id} · ${cai[0]}`)
  }
  console.log(`Zone protejate: ${activa.length} zone, ${aprobate} modificări aprobate, ${scutite} iertate pe lista aprobată, ${refuzate} refuzate.`)
  return refuzate ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)) }
  catch (error) { console.error('OPRIT: gardul zonelor protejate: ' + error.message.split('\n')[0]); process.exitCode = 1 }
}
