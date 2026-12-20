#!/usr/bin/env node
// F1 · Raportul de migrare pe biblioteca `components/ui`.
//
// node teste/vizual/raport-migrare.mjs            → scrie raportul (MD + JSON)
// node teste/vizual/raport-migrare.mjs --garda    → pică dacă un fișier are mai
//      multe controale făcute local (button/input/select/textarea) sau culori
//      scrise de mână decât în linia de bază aprobată.
// node teste/vizual/raport-migrare.mjs --baza     → rescrie linia de bază (doar
//      după o migrare care scade numerele; niciodată ca să treacă o regresie).
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const OUT = path.join(ROOT, 'teste', 'vizual')
const BASELINE = path.join(OUT, 'migrare-baza.json')
const SCAN = ['app', 'components']
const SKIP_DIRS = new Set(['node_modules', '.next', 'api', 'ui'])

// Zonele din mandat, după numele fișierului sau al folderului (prima potrivire).
const ZONES = [
  ['Misiuni', /mission|coordinator/i],
  ['Proiecte', /project|workspace(?!Root)|board/i],
  ['Taskuri', /task/i],
  ['Automatizări', /automation|schedule|recipe/i],
  ['Favorite', /favorite|pinned/i],
  ['Setări', /settings|preference|connection|account|apikey|provider/i],
  ['Caută', /search/i],
  ['Nou', /newchat|new-chat|welcome|onboarding|start/i],
  ['Acasă', /home/i],
  ['Sidebar și bara Figma', /sidebar|figma|bar(?=[A-Z.])|titlebar/i],
  ['Chat', /chat|composer|conversation|assistant|response|message|turn|attachment|voice/i],
  ['Browser și previzualizare', /browser|preview|android|ios|device/i],
  ['Vitrina', /vitrina/i],
]

const RAW_CONTROL = /<(button|input|select|textarea)(?=[\s>/])/g
const HARD_COLOR = /#[0-9a-fA-F]{3,8}\b(?![0-9a-zA-Z_-])|\brgba?\(|\bhsla?\(/g
// F4 · regulile de gust ale lui Maintainer: fără acordeoane, fără butoane dezactivate.
const ACCORDION = /<details(?=[\s>])|Accordion[A-Z]?\w*/g
const DISABLED_BUTTON = /<(?:Button|button)[^>]*?disabled(?=[\s=>/])/g
const UI_IMPORT = /from\s+['"](?:@\/|(?:\.\.\/)+)components\/ui(?:\/[^'"]*)?['"]/

function walk(dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name), files)
    } else if (entry.name.endsWith('.tsx') && !/\.(test|spec)\.tsx$/.test(entry.name)) {
      files.push(path.join(dir, entry.name))
    }
  }
  return files
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
}

function zoneOf(relative) {
  const key = relative.replace(/\\/g, '/')
  for (const [zone, pattern] of ZONES) if (pattern.test(key)) return zone
  return 'Altele'
}

export function scan() {
  const rows = []
  for (const base of SCAN) {
    const dir = path.join(ROOT, base)
    if (!fs.existsSync(dir)) continue
    for (const file of walk(dir)) {
      const relative = path.relative(ROOT, file).replace(/\\/g, '/')
      const source = stripComments(fs.readFileSync(file, 'utf8'))
      const raw = [...source.matchAll(RAW_CONTROL)].map(m => m[1])
      const colors = (source.match(HARD_COLOR) ?? []).length
      const usesLibrary = UI_IMPORT.test(source)
      const accordions = (source.match(ACCORDION) ?? []).length
      const disabledButtons = (source.match(DISABLED_BUTTON) ?? []).length
      const status = raw.length === 0 && colors === 0
        ? (usesLibrary ? 'migrat' : 'neutru')
        : (usesLibrary ? 'amestec' : 'deloc')
      rows.push({ file: relative, zone: zoneOf(relative), usesLibrary, rawControls: raw.length,
        rawKinds: [...new Set(raw)].sort(), hardColors: colors, accordions, disabledButtons, status })
    }
  }
  return rows.sort((a, b) => a.file.localeCompare(b.file))
}

function summarize(rows) {
  const zones = new Map()
  for (const row of rows) {
    const z = zones.get(row.zone) ?? { zone: row.zone, migrat: 0, amestec: 0, deloc: 0, neutru: 0, rawControls: 0, hardColors: 0 }
    z[row.status] += 1
    z.rawControls += row.rawControls
    z.hardColors += row.hardColors
    zones.set(row.zone, z)
  }
  return [...zones.values()].map(z => {
    const counted = z.migrat + z.amestec + z.deloc
    return { ...z, procent: counted === 0 ? 100 : Math.round(1000 * z.migrat / counted) / 10 }
  }).sort((a, b) => a.zone.localeCompare(b.zone, 'ro'))
}

function markdown(rows, zones) {
  const counted = rows.filter(r => r.status !== 'neutru')
  const migrated = counted.filter(r => r.status === 'migrat').length
  const total = counted.length ? Math.round(1000 * migrated / counted.length) / 10 : 100
  const lines = [
    '# Raport migrare `components/ui`',
    '',
    `Generat automat de \`teste/vizual/raport-migrare.mjs\`. Total: **${total}%** migrat (${migrated}/${counted.length} fișiere cu interfață).`,
    '',
    '„Migrat” = folosește biblioteca și nu are nici controale făcute local, nici culori scrise de mână. „Amestec” = folosește biblioteca, dar mai are piese locale. „Deloc” = nu folosește biblioteca deloc. Fișierele fără controale și fără culori nu intră în procent.',
    '',
    '| Zonă | Migrat % | Migrat | Amestec | Deloc | Controale locale | Culori de mână |',
    '|---|---|---|---|---|---|---|',
    ...zones.map(z => `| ${z.zone} | ${z.procent}% | ${z.migrat} | ${z.amestec} | ${z.deloc} | ${z.rawControls} | ${z.hardColors} |`),
    '',
    '## Reguli de gust (F4)',
    '',
    `Acordeoane: ${rows.reduce((n, r) => n + r.accordions, 0)} · Butoane dezactivate: ${rows.reduce((n, r) => n + r.disabledButtons, 0)}. Garda pică la orice creștere față de linia de bază.`,
    '',
    ...rows.filter(r => r.accordions || r.disabledButtons).map(r => `- \`${r.file}\`: ${r.accordions} acordeoane, ${r.disabledButtons} butoane dezactivate`),
    '',
    '## Ce a rămas, fișier cu fișier',
    '',
    '| Fișier | Zonă | Stare | Controale locale | Culori de mână |',
    '|---|---|---|---|---|',
    ...rows.filter(r => r.status === 'amestec' || r.status === 'deloc')
      .sort((a, b) => (b.rawControls + b.hardColors) - (a.rawControls + a.hardColors))
      .map(r => `| \`${r.file}\` | ${r.zone} | ${r.status} | ${r.rawControls}${r.rawKinds.length ? ` (${r.rawKinds.join(', ')})` : ''} | ${r.hardColors} |`),
    '',
  ]
  return lines.join('\n')
}

function guard(rows) {
  if (!fs.existsSync(BASELINE)) {
    console.error('Lipsește linia de bază teste/vizual/migrare-baza.json. Rulează o dată cu --baza.')
    return 1
  }
  const base = JSON.parse(fs.readFileSync(BASELINE, 'utf8')).files
  const problems = []
  for (const row of rows) {
    const before = base[row.file] ?? { rawControls: 0, hardColors: 0 }
    if (row.rawControls > before.rawControls) {
      problems.push(`${row.file}: ${row.rawControls} controale făcute local (baza ${before.rawControls}). Folosește Button/Input/Select/Textarea din components/ui.`)
    }
    for (const [key, sentence] of [['accordions', 'acordeoane (regula: fără acordeoane)'],
      ['disabledButtons', 'butoane dezactivate (regula: fără butoane gri, neapăsabile)']]) {
      if (row[key] > (before[key] ?? 0)) problems.push(`${row.file}: ${row[key]} ${sentence}, baza ${before[key] ?? 0}.`)
    }
    if (row.hardColors > before.hardColors) {
      problems.push(`${row.file}: ${row.hardColors} culori scrise de mână (baza ${before.hardColors}). Folosește tokenii din design-tokens.css.`)
    }
  }
  if (problems.length) {
    console.error(`Garda migrării a picat (${problems.length}):\n- ` + problems.join('\n- '))
    return 1
  }
  console.log(`Garda migrării: OK, ${rows.length} fișiere, nicio piesă locală nouă.`)
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rows = scan()
  if (process.argv.includes('--garda')) process.exit(guard(rows))
  if (process.argv.includes('--baza')) {
    const files = Object.fromEntries(rows.filter(r => r.rawControls || r.hardColors || r.accordions || r.disabledButtons)
      .map(r => [r.file, { rawControls: r.rawControls, hardColors: r.hardColors, accordions: r.accordions, disabledButtons: r.disabledButtons }]))
    fs.writeFileSync(BASELINE, JSON.stringify({ schema: 'codevalanche-ui-migration-baseline/v1', files }, null, 2) + '\n')
    console.log(`Linia de bază scrisă: ${Object.keys(files).length} fișiere cu piese locale.`)
  }
  const zones = summarize(rows)
  fs.mkdirSync(OUT, { recursive: true })
  fs.writeFileSync(path.join(OUT, 'RAPORT-MIGRARE.md'), markdown(rows, zones))
  fs.writeFileSync(path.join(OUT, 'raport-migrare.json'), JSON.stringify({ zones, files: rows }, null, 2) + '\n')
  for (const z of zones) console.log(`${z.zone.padEnd(28)} ${String(z.procent).padStart(5)}%  (${z.migrat}/${z.migrat + z.amestec + z.deloc})`)
}
