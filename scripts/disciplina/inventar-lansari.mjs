#!/usr/bin/env node
// P13/P34 (execuție 36): every Windows launch path outside the common launcher
// is listed with a validated reason. A new path, a stale entry, an unknown
// category or a reason without proof stops the gate.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { maskCommentsAndStrings } from '../platform-boundary-check.mjs'
import { eDeProdus, masoara } from './porniri-shell.mjs'

export const LISTA = 'scripts/disciplina/inventar-lansari.json'
const SCHEMA = 'codevalanche.inventar-lansari@1'
const ROOTS = ['app', 'components', 'desktop', 'hooks', 'lib', 'src', 'web-remote']
// Common-launcher entry points that deliberately start a process outside the
// launcher's Job: every caller needs its own line in the inventory.
const OCOLITOARE = ['spawn_outliving_owner', 'spawn_interactive', 'spawn_deferred_launch', 'spawn_outside_package', 'spawn_outside_package_held']
const APEL = new RegExp(String.raw`(?<!fn\s+)\b(` + OCOLITOARE.join('|') + String.raw`)\s*\(`, 'gu')

export function masoaraOcoliri(cale, text) {
  if (!cale.endsWith('.rs') || !eDeProdus(cale) || !OCOLITOARE.some(n => text.includes(n))) return []
  const cod = maskCommentsAndStrings(text, true, true, cale)
  const contor = new Map()
  for (const m of cod.matchAll(APEL)) contor.set(m[1], (contor.get(m[1]) ?? 0) + 1)
  return [...contor].map(([apel, numar]) => ({ fisier: cale, apel, numar }))
}

/** Every launch outside the common launcher: direct ones and the named bypasses. */
export function inventariaza(fisiere, citeste) {
  const directe = masoara(fisiere, citeste).filter(x => x.porniri)
    .map(x => ({ fisier: x.f, apel: 'directa', numar: x.porniri }))
  const numite = fisiere.flatMap(f => {
    const text = citeste(f)
    return text === undefined ? [] : masoaraOcoliri(f, text)
  })
  return [...directe, ...numite]
}

export function verificaInventar(masurat, inventar, exista) {
  const opriri = []
  if (inventar?.schema !== SCHEMA) return ['OPRIT versiunea inventarului de lansări este necunoscută']
  const categorii = inventar.categorii ?? {}
  const cheie = x => x.fisier + ' · ' + x.apel
  const listate = new Map()
  for (const o of inventar.ocoliri ?? []) {
    if (listate.has(cheie(o))) opriri.push('OPRIT intrare dublă în inventarul de lansări: ' + cheie(o))
    listate.set(cheie(o), o)
    if (!Object.hasOwn(categorii, o.categorie)) opriri.push('OPRIT categorie nevalidată pentru ' + cheie(o) + ': ' + o.categorie)
    if (/moștenit|mostenit/iu.test(JSON.stringify(o))) opriri.push('OPRIT ocolire nevalidată (moștenită) în ' + cheie(o))
    const dovada = String(o.dovada ?? '').replace(/:\d+(?:[-–]\d+)?$/u, '')
    if (!dovada || !exista(dovada)) opriri.push('OPRIT dovada lipsește pentru ' + cheie(o) + ': ' + (o.dovada ?? ''))
    if (!Number.isSafeInteger(o.numar) || o.numar < 1) opriri.push('OPRIT număr invalid pentru ' + cheie(o))
  }
  const vazute = new Set()
  for (const m of masurat) {
    vazute.add(cheie(m))
    const o = listate.get(cheie(m))
    if (!o) opriri.push('OPRIT lansare în afara lansatorului comun, neinventariată: ' + cheie(m) + ' (' + m.numar + ') · folosește spawn_background sau adaugă-o în ' + LISTA + ' cu categoria și dovada')
    else if (o.numar !== m.numar) opriri.push('OPRIT inventarul spune ' + o.numar + ', codul are ' + m.numar + ': ' + cheie(m))
  }
  for (const k of listate.keys()) if (!vazute.has(k)) opriri.push('OPRIT intrare învechită în inventarul de lansări: ' + k)
  return opriri
}

export function verificaRepo(repo) {
  const git = argv => execFileSync('git', argv, { cwd: repo, maxBuffer: 64 << 20 })
  const fisiere = [...new Set(git(['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...ROOTS])
    .toString('utf8').split('\0').filter(Boolean))].filter(f => existsSync(path.join(repo, f)))
  const disponibile = new Set(fisiere)
  const citeste = f => disponibile.has(f) ? readFileSync(path.join(repo, f), 'utf8') : undefined
  const masurat = inventariaza(fisiere, citeste)
  const inventar = JSON.parse(readFileSync(path.join(repo, LISTA), 'utf8'))
  return { masurat, opriri: verificaInventar(masurat, inventar, f => existsSync(path.join(repo, f))) }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repo = path.resolve(fileURLToPath(new URL('../..', import.meta.url)))
  const { masurat, opriri } = verificaRepo(repo)
  for (const o of opriri) console.error(o)
  console.log('inventar-lansari: ' + masurat.reduce((n, x) => n + x.numar, 0) + ' lansări în afara lansatorului comun, toate validate' + (opriri.length ? ' · OPRIT' : ' · verde'))
  process.exitCode = opriri.length ? 1 : 0
}
