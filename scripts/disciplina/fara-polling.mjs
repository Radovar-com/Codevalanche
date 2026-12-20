#!/usr/bin/env node
import { createHash } from 'node:crypto'
import ts from 'typescript'
import { ruleazaGardApeluri } from './plafon-apeluri.mjs'

const LISTA = 'scripts/disciplina/garduri/polling.json'
const CAI = ['app', 'components', 'lib', 'hooks']
const API = 'setInterval'
const sursa = cale => /\.[cm]?[jt]sx?$/u.test(cale)
  && !/(?:^|\/)(?:tests?|__tests__|generated|vendor)\/|[._-](?:test|tests|spec)\.[^.]+$|\.d\.[cm]?ts$/u.test(cale)
const imprimanta = ts.createPrinter({ removeComments: true })

function numeExpresie(expresie) {
  if (ts.isIdentifier(expresie) || ts.isStringLiteralLike(expresie)) return expresie.text
  if (ts.isPropertyAccessExpression(expresie)) return expresie.name.text
  if (ts.isElementAccessExpression(expresie) && ts.isStringLiteralLike(expresie.argumentExpression)) {
    return expresie.argumentExpression.text
  }
  return ''
}

function numeProprietari(apel, ast) {
  const nume = []
  for (let node = apel.parent; node && node !== ast; node = node.parent) {
    if ((ts.isFunctionLike(node) || ts.isVariableDeclaration(node) || ts.isClassLike(node) || ts.isPropertyAssignment(node)) && node.name) {
      nume.push(node.name.getText(ast))
    }
  }
  return nume.reverse()
}

function masoara(cale, text) {
  const ast = ts.createSourceFile(cale, text.replaceAll('\r\n', '\n'), ts.ScriptTarget.Latest, true)
  const aliasuri = new Set([API])
  const apeluri = []
  const variabile = []
  function colecteaza(node) {
    if (ts.isImportSpecifier(node) && !node.isTypeOnly && !node.parent.parent.isTypeOnly && node.propertyName?.text === API) {
      aliasuri.add(node.name.text)
    }
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && ts.isIdentifier(node.name)
      && node.propertyName && numeExpresie(node.propertyName) === API) aliasuri.add(node.name.text)
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) variabile.push(node)
    ts.forEachChild(node, colecteaza)
  }
  colecteaza(ast)
  let gasite
  do {
    gasite = aliasuri.size
    for (const { name, initializer } of variabile) {
      if (aliasuri.has(numeExpresie(initializer))) aliasuri.add(name.text)
    }
  } while (aliasuri.size !== gasite)
  function cauta(node) {
    if (ts.isCallExpression(node) && aliasuri.has(numeExpresie(node.expression))) {
      const continut = imprimanta.printNode(ts.EmitHint.Expression, node, ast)
      const hash = createHash('sha256').update(JSON.stringify([numeProprietari(node, ast), continut])).digest('hex').slice(0, 20)
      const rand = ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1
      apeluri.push({ cheie: [cale, API, hash].join('|'), cale, rand })
    }
    ts.forEachChild(node, cauta)
  }
  cauta(ast)
  return apeluri
}

ruleazaGardApeluri(import.meta.url, {
  lista: LISTA, cuvant: API, radacini: CAI, sursa, masoara,
  titlu: 'Polling', subiect: 'de polling',
  mesajNou: ({ cale, rand }) => `apel de polling nou în ${cale}:${rand} (setInterval).`,
  mesajScade: 'lista de polling include apeluri scoase. Rulează fara-polling.mjs --scrie pentru a o coborî.',
})
