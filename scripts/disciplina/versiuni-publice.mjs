#!/usr/bin/env node
// Pe pagina publică de versiuni rămâne doar ultima versiune și manifestul harness-ului.
//
//   node scripts/disciplina/versiuni-publice.mjs [--repo-public <proprietar/nume>]
//
// Legea e a lui Maintainer (25 nov 2026): fără versiuni vechi publice, nu ne întoarcem la ele.
// Comanda doar CITEȘTE lista publică (prin `gh`) și iese cu 1 dacă sunt mai multe versiuni.
// Se rulează după fiecare publicare; cere rețea, deci nu face parte din `npm run disciplina`.
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_PUBLIC = 'Radovar-com/codevalanche-desktop-releases'
export const ETICHETA_MANIFEST = 'harness-manifest'

/** `versiuni`: rândurile publice, fiecare cu `tagName`. */
export function judecaVersiuni(versiuni) {
  const etichete = versiuni.map(v => v.tagName)
  const aplicatie = etichete.filter(e => e !== ETICHETA_MANIFEST)
  const probleme = []
  if (aplicatie.length > 1) probleme.push(`sunt ${aplicatie.length} versiuni publice ale aplicației (${aplicatie.join(', ')}); trebuie să rămână doar ultima`)
  if (aplicatie.length === 0) probleme.push('nu e publică nicio versiune a aplicației')
  if (!etichete.includes(ETICHETA_MANIFEST)) probleme.push(`lipsește ${ETICHETA_MANIFEST}`)
  return { ok: probleme.length === 0, probleme, aplicatie }
}

function main(argv) {
  const i = argv.indexOf('--repo-public')
  const repo = i >= 0 ? argv[i + 1] : REPO_PUBLIC
  const r = spawnSync('gh', ['release', 'list', '--repo', repo, '--limit', '100', '--json', 'tagName'], { encoding: 'utf8' })
  if (r.error || r.status !== 0) { console.error(`OPRIT: lista publică nu a putut fi citită (${(r.error?.message ?? r.stderr ?? '').trim().split('\n')[0]}). Necitit nu înseamnă în regulă.`); return 1 }
  const rezultat = judecaVersiuni(JSON.parse(r.stdout))
  for (const p of rezultat.probleme) console.error(`OPRIT: ${p}`)
  console.log(rezultat.ok ? `Versiuni publice: doar ${rezultat.aplicatie[0]} și ${ETICHETA_MANIFEST}.` : `Versiuni publice: ${rezultat.probleme.length} probleme.`)
  return rezultat.ok ? 0 : 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
