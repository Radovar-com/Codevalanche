#!/usr/bin/env node
// Siguranțe pe panourile ecranului: fiecare panou mare montat la nivelul ferestrei stă într-o
// limită de eroare (CodevalancheStudioPanelBoundary), ca un defect de desenare să scoată doar
// acel panou, nu toată fereastra.
//
//   node scripts/disciplina/sigurante-panouri.mjs [--scrie] [--json]
//
// Ce oprește (ieșire 1):
//   - un panou montat într-un fișier-fereastră în afara unei siguranțe și care nu e pe lista de
//     excepții (cu motiv);
//   - o montare înscrisă care a pierdut limita proprie, are dubluri sau o cheie
//     construită ca obiect nou la fiecare desenare;
//   - mai puține siguranțe decât spune lista (`minim` poate doar să crească);
//   - o intrare de ecran (page/layout web sau desktop static, intrarea Browser Remote) care nu
//     e nici fereastră urmărită, nici în `suprafete` cu motivul pentru care e acoperită altfel:
//     o suprafață nouă intră în inventar înainte să ajungă la utilizator.
// Ce e „panou”: o componentă al cărei nume se potrivește cu `panou` din listă sau care e încărcată
// cu `dynamic(...)` / `lazy(...)` în acel fișier (o bucată mare, adusă separat).
// `--scrie` ridică `minim` la ce se vede acum; nu îl coboară și nu adaugă excepții.
//
// Uneltele din acest dosar nu citesc mediul (process.env).
import { existsSync, globSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const aici = path.dirname(fileURLToPath(import.meta.url))
const repo = path.join(aici, '../..')
export const LISTA = path.join(aici, 'garduri', 'sigurante-panouri.json')

const numeEticheta = eticheta => (ts.isIdentifier(eticheta) ? eticheta.text : undefined)
const ADUCE_SEPARAT = new Set(['dynamic', 'lazy'])
const numeApel = apel => ts.isIdentifier(apel.expression) ? apel.expression.text
  : ts.isPropertyAccessExpression(apel.expression) ? apel.expression.name.text : undefined

/** Intrările de ecran ale aplicației: fiecare trebuie să fie în inventar. */
export function intrariEcran(radacina = repo) {
  const gasite = [
    ...globSync('app/**/page.tsx', { cwd: radacina }),
    ...globSync('app/**/layout.tsx', { cwd: radacina }),
    ...globSync('desktop/studio-static/app/**/page.tsx', { cwd: radacina }),
    ...globSync('desktop/studio-static/app/**/layout.tsx', { cwd: radacina }),
    ...globSync('web-remote/browserEntry.tsx', { cwd: radacina }),
  ]
  return [...new Set(gasite.map(f => f.split(path.sep).join('/')))].sort()
}

/** O intrare de ecran neinventariată oprește; o suprafață din inventar care nu mai există se spune. */
export function judecaInventar(lista, intrari) {
  const opriri = [], note = []
  const urmarite = new Set(lista.ferestre)
  const acoperite = lista.suprafete ?? {}
  for (const intrare of intrari) {
    if (urmarite.has(intrare)) continue
    const motiv = acoperite[intrare]
    if (typeof motiv !== 'string' || !motiv.trim()) opriri.push(`suprafață fără inventar: ${intrare}; adaug-o în „ferestre” (cu siguranțe pe panouri) sau în „suprafete” cu motivul pentru care e acoperită`)
  }
  const existente = new Set(intrari)
  for (const intrare of Object.keys(acoperite)) if (!existente.has(intrare)) note.push(`suprafața „${intrare}” nu mai există; scoate-o din listă`)
  return { opriri, note }
}

const atribut = (tag, nume) => tag.attributes.properties.find(p => ts.isJsxAttribute(p) && p.name.getText() === nume)?.initializer
function numeLimita(nod) {
  if (!nod) return []
  if (ts.isStringLiteralLike(nod)) return [nod.text]
  if (ts.isJsxExpression(nod)) return numeLimita(nod.expression)
  if (ts.isConditionalExpression(nod)) return [...numeLimita(nod.whenTrue), ...numeLimita(nod.whenFalse)]
  return []
}

// Numai copiii sunt protejați. Conținutul de rezervă primit prin proprietăți
// aparține părintelui. Pentru montările independente contează cea mai apropiată
// limită, altfel un panou defect poate înlocui inclusiv conversația.
function dezveleste(nod) {
  while (nod && (ts.isParenthesizedExpression(nod) || ts.isAsExpression(nod)
    || ts.isSatisfiesExpression(nod) || ts.isNonNullExpression(nod))) nod = nod.expression
  return nod
}

// O identitate nouă la fiecare randare poate relansa la nesfârșit panoul căzut.
// Verificăm doar formele de cod recunoscute aici. Comportamentul e probat în Chromium.
function instabila(nod) {
  const expr = dezveleste(nod)
  if (!expr) return false
  if (ts.isConditionalExpression(expr)) return instabila(expr.whenTrue) || instabila(expr.whenFalse)
  if (ts.isBinaryExpression(expr) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken,
    ts.SyntaxKind.AmpersandAmpersandToken].includes(expr.operatorToken.kind)) return instabila(expr.left) || instabila(expr.right)
  if (ts.isCallExpression(expr)) return ['Math.random', 'Date.now', 'performance.now', 'crypto.randomUUID'].includes(expr.expression.getText())
  return ts.isObjectLiteralExpression(expr) || ts.isArrayLiteralExpression(expr)
    || ts.isNewExpression(expr) || ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)
}

function citesteLimita(tag) {
  const nume = numeLimita(atribut(tag, 'name'))
  const reset = atribut(tag, 'resetKey')
  const cheie = dezveleste(reset && ts.isJsxExpression(reset) ? reset.expression : undefined)
  const dinamica = !!cheie && !ts.isLiteralExpression(cheie)
    && ![ts.SyntaxKind.NullKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.TrueKeyword].includes(cheie.kind)
    && !(ts.isIdentifier(cheie) && cheie.text === 'undefined')
  return { nume, instabila: instabila(cheie), dinamica, copii: [] }
}

export function citesteFereastra(text, numeFisier, reguli) {
  const sursa = ts.createSourceFile(numeFisier, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const sigurante = new Set(reguli.siguranta)
  const panou = new RegExp(reguli.panou, 'u')
  const cerute = reguli.montari?.[numeFisier]
  const fereastra = !reguli.ferestre || reguli.ferestre.includes(numeFisier)
  const aduseSeparat = new Set()
  const cauta = nod => {
    if (ts.isVariableDeclaration(nod) && ts.isIdentifier(nod.name) && nod.initializer && ts.isCallExpression(nod.initializer)
      && ADUCE_SEPARAT.has(numeApel(nod.initializer))) aduseSeparat.add(nod.name.text)
    ts.forEachChild(nod, cauta)
  }
  if (fereastra) cauta(sursa)
  const limite = [], descoperite = []
  const mergi = (nod, limita) => {
    const tag = ts.isJsxElement(nod) ? nod.openingElement : ts.isJsxSelfClosingElement(nod) ? nod : undefined
    if (tag) {
      const nume = numeEticheta(tag.tagName)
      if (sigurante.has(nume)) {
        const aici = citesteLimita(tag)
        limite.push(aici)
        mergi(tag.attributes, limita)
        if (ts.isJsxElement(nod)) for (const copil of nod.children) mergi(copil, aici)
        return
      }
      if (nume && fereastra && !limita && (panou.test(nume) || aduseSeparat.has(nume))) {
        descoperite.push({ nume, linie: sursa.getLineAndCharacterOfPosition(tag.getStart(sursa)).line + 1 })
      }
      if (nume) limita?.copii.push(nume)
    }
    if (limita && ts.isJsxExpression(nod) && ts.isJsxElement(nod.parent) && nod.expression && ts.isIdentifier(nod.expression)) {
      limita.copii.push(nod.expression.text)
    }
    ts.forEachChild(nod, copil => mergi(copil, limita))
  }
  mergi(sursa, null)
  const rezultat = { sigurante: limite.length, descoperite }
  if (cerute) {
    const resurse = new Set(reguli.resurse?.[numeFisier] ?? [])
    rezultat.montari = Object.entries(cerute).map(([nume, componenta]) => {
      const gasite = limite.filter(limita => limita.nume.includes(nume))
      const ok = gasite.length === 1 && !gasite[0].instabila
        && (!resurse.has(nume) || gasite[0].dinamica)
        && gasite[0].copii.filter(copil => copil === componenta).length === 1
      return { nume, componenta, ok }
    })
  }
  return rezultat
}

export function fisierePanouri(lista) {
  return [...new Set([...lista.ferestre, ...Object.keys(lista.montari ?? {})])]
}

/** Ce e nou față de listă oprește; ce s-a îmbunătățit se spune. */
export function judeca(lista, vazut) {
  const opriri = [], note = []
  let total = 0, montari = 0, acoperite = 0
  for (const [fisier, fereastra] of Object.entries(vazut)) {
    total += fereastra.sigurante
    for (const { nume, componenta, ok } of fereastra.montari ?? []) {
      montari++
      if (ok) acoperite++
      else opriri.push(`${fisier}: ${componenta} trebuie să aibă o singură limită locală „${nume}”, cu cheie stabilă`)
    }
    const iertate = lista.faraSiguranta?.[fisier] ?? {}
    const intalnite = new Set()
    for (const { nume, linie } of fereastra.descoperite) {
      intalnite.add(nume)
      if (!(nume in iertate)) opriri.push(`panou fără siguranță: ${nume} (${fisier}:${linie}); pune-l într-un <${lista.siguranta[0]}>`)
    }
    for (const nume of Object.keys(iertate)) if (!intalnite.has(nume)) note.push(`excepția „${nume}” din ${fisier} nu mai e folosită; scoate-o din listă`)
  }
  if (total < lista.minim) opriri.push(`siguranțe pe panouri: ${total}, erau ${lista.minim}`)
  else if (total > lista.minim) note.push(`siguranțe pe panouri: ${total}; lista poate urca de la ${lista.minim} (rulați cu --scrie)`)
  return { opriri, note, total, montari, acoperite }
}

function main(argv) {
  if (!existsSync(LISTA)) {
    console.error('OPRIT: lipsește lista scripts/disciplina/garduri/sigurante-panouri.json')
    return 1
  }
  const lista = JSON.parse(readFileSync(LISTA, 'utf8'))
  const vazut = {}
  const lipsa = []
  for (const fisier of fisierePanouri(lista)) {
    const cale = path.join(repo, fisier)
    if (!existsSync(cale)) { lipsa.push(fisier); continue }
    vazut[fisier] = citesteFereastra(readFileSync(cale, 'utf8'), fisier, lista)
  }
  const { opriri, note, total, montari, acoperite } = judeca(lista, vazut)
  const inventar = judecaInventar(lista, intrariEcran())
  opriri.push(...inventar.opriri)
  note.push(...inventar.note)
  for (const fisier of lipsa) opriri.push(`fișierul-fereastră ${fisier} nu mai există; actualizează lista`)
  if (argv.includes('--scrie') && !opriri.length && total > lista.minim) {
    lista.minim = total
    writeFileSync(LISTA, JSON.stringify(lista, null, 1) + '\n')
    console.log(`Lista ridicată la ${total}.`)
  }
  if (argv.includes('--json')) console.log(JSON.stringify({ total, minim: lista.minim, montari, acoperite, opriri, note, vazut }, null, 1))
  for (const nota of note) console.log(`NOTĂ: ${nota}`)
  for (const oprire of opriri) console.log(`OPRIT: ${oprire}`)
  console.log(`Siguranțe pe panouri: ${total} (minim ${lista.minim}), ${acoperite}/${montari} montări verificate, ${opriri.length} opriri.`)
  return opriri.length ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
