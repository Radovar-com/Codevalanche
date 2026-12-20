#!/usr/bin/env node
// Foaia de note a examenului: citește playwright.json al unei rulări și scrie EXAMEN.md + examen.json lângă el.
// Cifre pe un cântar fix: câte sarcini din câte, pe categorii, plus câte au picat pe ce vede omul și câte pe ce
// găsește în proiect. Fără păreri și fără model-judecător.
//   node teste/examen/scor.mjs <folderul rulării> [versiune]
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const CATEGORII = ['trimite', 'stop', 'coada', 'conflict', 'pr', 'proiect-nou']

/** Adnotările `examen` din raportul Playwright, una pe sarcină (ultima încercare). */
export function sarciniDin(report) {
  const rows = []
  const walk = suite => {
    for (const spec of suite.specs ?? []) for (const t of spec.tests ?? []) {
      const last = t.results?.at(-1)
      const note = [...(last?.annotations ?? []), ...(t.annotations ?? [])].filter(a => a.type === 'examen').at(-1)
      if (note) rows.push({ ...JSON.parse(note.description), stare: last?.status ?? 'necunoscut' })
      else rows.push({ id: spec.title.split(' ')[0], categorie: spec.title.split(' ')[1]?.replace(':', '') ?? '?', titlu: spec.title, ok: false, oprit: 'testul nu a lăsat nicio notă', verificari: [], stare: last?.status ?? 'necunoscut' })
    }
    for (const child of suite.suites ?? []) walk(child)
  }
  for (const suite of report.suites ?? []) walk(suite)
  // Sarcinile care nu au devenit teste (cer ceva din afara calculatorului) sunt trecute de fiecare sarcină rulată.
  for (const row of nerulateDin(report)) if (!rows.some(known => known.id === row.id)) rows.push({ ...row, stare: 'nerulat' })
  return rows.sort((a, b) => a.id.localeCompare(b.id))
}

function nerulateDin(report) {
  const found = new Map()
  const walk = suite => {
    for (const spec of suite.specs ?? []) for (const t of spec.tests ?? []) for (const note of [...(t.results?.at(-1)?.annotations ?? []), ...(t.annotations ?? [])]) {
      if (note.type === 'examen-nerulate') for (const row of JSON.parse(note.description)) found.set(row.id, row)
    }
    for (const child of suite.suites ?? []) walk(child)
  }
  for (const suite of report.suites ?? []) walk(suite)
  return [...found.values()]
}

/** Nota: o sarcină e luată doar dacă toate verificările ei sunt bune. Sarcinile nerulate nu intră la numitor. */
export function scor(rows) {
  const rulate = rows.filter(row => !row.nerulat)
  const picaPe = (row, martor) => (row.verificari ?? []).some(v => v.martor === martor && !v.ok)
  const peCategorii = Object.fromEntries(CATEGORII.map(categorie => {
    const ale = rulate.filter(row => row.categorie === categorie)
    return [categorie, { luate: ale.filter(row => row.ok).length, din: ale.length }]
  }))
  return {
    luate: rulate.filter(row => row.ok).length,
    din: rulate.length,
    nerulate: rows.length - rulate.length,
    peCategorii,
    picatePeEcran: rulate.filter(row => !row.ok && picaPe(row, 'ecran')).map(row => row.id),
    picatePeProiect: rulate.filter(row => !row.ok && picaPe(row, 'proiect')).map(row => row.id),
    impiedicate: rulate.filter(row => !row.ok && row.oprit).map(row => row.id),
  }
}

export function foaie(rows, versiune) {
  const s = scor(rows)
  const agent = rows.find(row => row.agent)?.agent ?? '?'
  const lines = [
    `# Examenul agenților · ${versiune} · ${agent}`,
    '',
    `**${s.luate} din ${s.din} sarcini luate.**${s.nerulate ? ` ${s.nerulate} nerulate (nu intră în notă).` : ''}`,
    '',
    '| Categorie | Luate | Din |',
    '|---|---|---|',
    ...CATEGORII.map(c => `| ${c} | ${s.peCategorii[c].luate} | ${s.peCategorii[c].din} |`),
    '',
    `Picate pe ce vede omul: ${s.picatePeEcran.join(', ') || 'niciuna'}. Picate pe ce găsește în proiect: ${s.picatePeProiect.join(', ') || 'niciuna'}. Împiedicate pe drum: ${s.impiedicate.join(', ') || 'niciuna'}.`,
    '',
    '| Sarcina | Ce face omul | Nota | Ce nu a ieșit |',
    '|---|---|---|---|',
  ]
  const cell = text => String(text ?? '').replace(/\|/gu, '\\|').replace(/\s+/gu, ' ').trim()
  for (const row of rows) {
    const nota = row.nerulat ? 'nerulată' : row.ok ? 'luată' : 'PICATĂ'
    const rele = (row.verificari ?? []).filter(v => !v.ok).map(v => `${v.martor === 'ecran' ? 'pe ecran' : 'în proiect'}: ${v.ce}${v.vazut ? ` (${v.vazut})` : ''}`)
    const motiv = row.nerulat ?? [row.oprit ? `s-a împiedicat: ${row.oprit}` : '', ...rele].filter(Boolean).join('; ')
    lines.push(`| ${row.id} | ${cell(row.titlu)} | ${nota}${row.durataS ? ` · ${row.durataS} s` : ''} | ${cell(motiv)} |`)
  }
  return lines.join('\n') + '\n'
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [folder, versiune = '?'] = process.argv.slice(2)
  if (!folder) { console.error('folosire: node teste/examen/scor.mjs <folderul rulării> [versiune]'); process.exit(2) }
  const rows = sarciniDin(JSON.parse(readFileSync(path.join(folder, 'playwright.json'), 'utf8').replace(/^﻿/u, '')))
  const s = scor(rows)
  writeFileSync(path.join(folder, 'EXAMEN.md'), foaie(rows, versiune))
  writeFileSync(path.join(folder, 'examen.json'), JSON.stringify({ versiune, ...s, sarcini: rows }, null, 2) + '\n')
  console.log(`EXAMEN ${versiune}: ${s.luate} din ${s.din} sarcini luate${s.nerulate ? `, ${s.nerulate} nerulate` : ''}.`)
}
