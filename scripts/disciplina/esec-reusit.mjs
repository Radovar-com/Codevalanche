#!/usr/bin/env node
// O salvare eșuată anunțată ca reușită: `try { await save() } catch { return true }` sau `{ ok: true }`.
//
//   node scripts/disciplina/esec-reusit.mjs [--repo <depozit>]
//
// Oprește orice catch din produs care prinde eșecul unei scrieri și se termină spunând „a mers”. Nu are listă de
// excepții: la introducerea regulii nu exista niciun loc. Perechea ei din Rust e legea „scriere-ignorata-rust”.
// Nu vede un eșec trecut sub tăcere cu `return null`: acela are și folosiri bune și îl citește un om.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const SCRIERE = /^(?:save|write|persist|store|set[A-Z]?Item|rename|unlink|rm$|delete|remove|append|commit|upload|put|sync|flush|apply|install)/u
const REUSIT = /^(?:ok|success|saved|written|done|complete)$/u

function spuneReusit(n) {
  if (!n) return false
  if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n)) return spuneReusit(n.expression)
  if (ts.isObjectLiteralExpression(n)) return n.properties.some(p => ts.isPropertyAssignment(p)
    && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && REUSIT.test(p.name.text) && p.initializer.kind === ts.SyntaxKind.TrueKeyword)
  return n.kind === ts.SyntaxKind.TrueKeyword
}

function scrie(nod) {
  if (ts.isCallExpression(nod)) {
    const f = nod.expression
    if (SCRIERE.test(ts.isIdentifier(f) ? f.text : ts.isPropertyAccessExpression(f) ? f.name.text : '')) return true
  }
  return Boolean(ts.forEachChild(nod, copil => scrie(copil) || undefined))
}

/** Rândurile (de la 1) unde eșecul unei scrieri e întors ca reușită. */
export function esecuriReusite(fisier, sursa) {
  if (!/\bcatch\b/u.test(sursa)) return []
  const arbore = ts.createSourceFile(fisier, sursa, ts.ScriptTarget.Latest, true, fisier.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const randuri = []
  const ultimulSpune = bloc => { const u = bloc.statements.at(-1); return Boolean(u && ts.isReturnStatement(u) && spuneReusit(u.expression)) }
  const pas = n => {
    const prins = ts.isCatchClause(n) ? ultimulSpune(n.block) && scrie(n.parent.tryBlock)
      : ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'catch'
        && n.arguments[0] && ts.isArrowFunction(n.arguments[0])
        && (ts.isBlock(n.arguments[0].body) ? ultimulSpune(n.arguments[0].body) : spuneReusit(n.arguments[0].body)) && scrie(n.expression.expression)
    if (prins) randuri.push(arbore.getLineAndCharacterOfPosition(n.getStart(arbore)).line + 1)
    ts.forEachChild(n, pas)
  }
  pas(arbore)
  return randuri
}

function main(argv) {
  const i = argv.indexOf('--repo')
  const repo = path.resolve(i >= 0 ? argv[i + 1] : fileURLToPath(new URL('../..', import.meta.url)))
  const r = spawnSync('git', ['grep', '-l', '-w', 'catch', '--', 'app', 'lib', 'components', 'desktop'], { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 26, windowsHide: true })
  if (r.error || r.status > 1) throw new Error(r.error?.message ?? r.stderr.trim())
  const fisiere = r.stdout.split(/\r?\n/u).filter(f => /\.[cm]?[jt]sx?$/u.test(f) && !/\.(?:test|spec|d)\.|(?:^|\/)tests?\//u.test(f))
  const gasite = fisiere.flatMap(f => esecuriReusite(f, readFileSync(path.join(repo, f), 'utf8')).map(rand => `${f}:${rand}`))
  for (const loc of gasite) console.error(`OPRIT: ${loc} prinde eșecul unei scrieri și răspunde că a reușit`)
  console.log(`Eșecuri anunțate ca reușite: ${gasite.length}.`)
  return gasite.length ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)) }
  catch (cauza) { console.error(`OPRIT: eșecuri anunțate ca reușite: ${cauza.message}`); process.exitCode = 1 }
}
