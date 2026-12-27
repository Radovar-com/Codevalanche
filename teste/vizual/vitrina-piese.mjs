#!/usr/bin/env node
// The exact list of Vitrina pieces (testing strategy, 24 Nov 2026).
//
// vitrina.spec.ts used to ask only for "more than 10 pieces" and then compared whatever it found, so a
// piece that vanished left the check with it, and a new piece wrote its own first screenshot. This list
// is the approved inventory: every piece the gallery declares, by its English name, and the pieces that
// have no approved screenshot yet (on 24 Nov 2026: 19 of 52, added after the references of 7 Nov).
//
// node teste/vizual/vitrina-piese.mjs          checks source, list and approved screenshots (exit 0 / 1)
// node teste/vizual/vitrina-piese.mjs --lista  prints the pieces the source declares today
import { localizedSource } from "../../tests/helpers/localizedTexts.mts"
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
export const GALLERY = 'app/studio/vitrina/_components/CodevalancheUiGallery.tsx'
export const LIST = 'teste/vizual/vitrina-piese.json'
export const THEMES = ['luminos', 'intunecat']

/** Same key as vitrina.spec.ts gives a piece's screenshot. */
export const slug = text => text.normalize('NFKD').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').toLowerCase()

/** Piece names the gallery source declares: name="…" literally, or name={t("key")} through the English bundle. */
export function piesePeSursa(source, english) {
  const names = []
  for (const match of source.matchAll(/<Piece\b[^>]*?\bname=(?:"([^"]+)"|\{t\("([^"]+)"\)\})/gu)) {
    if (match[1]) { names.push(match[1]); continue }
    const at = english.indexOf(`"${match[2]}":`)
    const value = at < 0 ? undefined : /^\s*"([^"]+)"/u.exec(english.slice(at + match[2].length + 3))?.[1]
    names.push(value ?? `?${match[2]}`)
  }
  return names
}

/** Every disagreement between the source, the approved list and the approved screenshots, in words. */
export function verifica({ source, english, list, images }) {
  const problems = []
  const declared = piesePeSursa(source, english)
  for (const name of declared.filter(n => n.startsWith('?'))) problems.push(`Piesa cu cheia ${name.slice(1)} nu are nume în engleză.`)
  for (const name of declared.filter(n => !list.piese.includes(n))) problems.push(`Piesă nouă, neaprobată în ${LIST}: „${name}”.`)
  for (const name of list.piese.filter(n => !declared.includes(n))) problems.push(`Piesă aprobată care lipsește din Vitrina: „${name}”.`)
  const keys = new Set(list.piese.map(slug))
  for (const theme of THEMES) {
    const have = new Set(images[theme] ?? [])
    for (const name of list.piese) {
      const key = slug(name)
      if (!have.has(key) && !list.faraReferinta.includes(key)) problems.push(`„${name}” nu are captura aprobată în tema ${theme}.`)
      if (have.has(key) && list.faraReferinta.includes(key)) problems.push(`„${name}” are acum captură aprobată în tema ${theme}: scoate-l din faraReferinta.`)
    }
    for (const key of have) if (!keys.has(key)) problems.push(`Captura aprobată ${theme}/${key}.png nu mai are piesă.`)
  }
  for (const key of list.faraReferinta) if (!keys.has(key)) problems.push(`faraReferinta numește o piesă care nu e în listă: ${key}.`)
  return problems
}

export function citeste(root = ROOT) {
  const read = relative => fs.readFileSync(path.join(root, relative), 'utf8')
  const images = Object.fromEntries(THEMES.map(theme => {
    const folder = path.join(root, 'teste/vizual/aprobate/vitrina', theme)
    return [theme, fs.existsSync(folder) ? fs.readdirSync(folder).filter(f => f.endsWith('.png')).map(f => f.slice(0, -4)) : []]
  }))
  return { source: read(GALLERY), english: localizedSource('enStudio'), list: JSON.parse(read(LIST)), images }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const input = citeste()
  if (process.argv.includes('--lista')) { console.log(JSON.stringify(piesePeSursa(input.source, input.english), null, 2)); process.exit(0) }
  const problems = verifica(input)
  if (problems.length) { console.error(`Vitrina nu se potrivește cu lista aprobată (${problems.length}):\n- ` + problems.join('\n- ')); process.exit(1) }
  console.log(`Vitrina: ${input.list.piese.length} piese, exact lista aprobată; ${input.list.faraReferinta.length} încă fără captură aprobată.`)
}
