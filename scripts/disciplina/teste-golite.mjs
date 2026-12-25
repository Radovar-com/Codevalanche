#!/usr/bin/env node
// Teste rămase cu numele, dar fără nicio verificare.
//
//   node scripts/disciplina/teste-golite.mjs --fata-de <commit>
//
// Compară fiecare test care există și la bază, și acum. Oprește când testul avea verificări și nu mai are niciuna
// sau când a primit una mereu adevărată (`assert.ok(true || ...)`, `assert.equal(a, a)`, `assert!(true)`).
// Un test care și-a mutat verificările într-o funcție chemată nou nu e golit. O golire voită se spune în mesajul commitului:
//   Removes-Test: <fișier>::<nume> — <motiv>
// Nu vede un test din care a dispărut doar o parte din verificări: pe acela îl citește un om.
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const VERIFICA = /assert|expect|verify|check|prove|must|should|refus|reject|panic|unwrap|throws|^(?:ok|fail|equal|match)$/iu
const nume = e => ts.isIdentifier(e) ? [e.text]
  : ts.isPropertyAccessExpression(e) ? [...nume(e.expression), e.name.text]
    : ts.isCallExpression(e) ? nume(e.expression) : []

function mereuAdevarat(n) {
  if (!n) return false
  if (ts.isParenthesizedExpression(n)) return mereuAdevarat(n.expression)
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.BarBarToken) return mereuAdevarat(n.left) || mereuAdevarat(n.right)
  return n.kind === ts.SyntaxKind.TrueKeyword || (ts.isNumericLiteral(n) && Number(n.text) !== 0)
}

function verificariJs(fisier, sursa) {
  const arbore = ts.createSourceFile(fisier, sursa, ts.ScriptTarget.Latest, true, fisier.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const teste = new Map()
  const masoara = argumente => {
    const r = { reale: 0, false: 0, chemate: new Set() }
    const pas = n => {
      if (ts.isCallExpression(n)) {
        const lant = nume(n.expression), [a, b] = n.arguments, ultim = lant.at(-1)
        if (ts.isIdentifier(n.expression)) r.chemate.add(ultim)
        if (lant.some(x => VERIFICA.test(x))) {
          const fals = lant[0] === 'assert' && (/^(?:assert|ok)$/u.test(ultim) ? mereuAdevarat(a)
            : /^(?:deep)?(?:strict)?equal$/iu.test(ultim) && Boolean(a && b) && a.getText(arbore) === b.getText(arbore))
          r[fals ? 'false' : 'reale']++
        }
      }
      ts.forEachChild(n, pas)
    }
    argumente.forEach(pas)
    return r
  }
  const cauta = n => {
    if (ts.isCallExpression(n) && /^(?:test|it)$/u.test(nume(n.expression)[0] ?? '') && n.arguments.length > 1) {
      const titlu = n.arguments[0]
      if (ts.isStringLiteralLike(titlu)) teste.set(titlu.text, masoara(n.arguments.slice(1)))
      else if (ts.isTemplateExpression(titlu)) teste.set(titlu.getText(arbore).replace(/\s+/gu, ' ').trim(), masoara(n.arguments.slice(1)))
    }
    ts.forEachChild(n, cauta)
  }
  cauta(arbore)
  return teste
}

const TEST_RUST = /#\s*\[\s*(?:\w+::)*test(?:\s*\([^\]]*\))?\s*\](?:\s*#\s*\[[^\]]*\]|\s*\/\/[^\n]*)*\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)/gu
function verificariRust(sursa) {
  const teste = new Map()
  for (const gasit of sursa.matchAll(TEST_RUST)) {
    const rand = sursa.lastIndexOf('\n', gasit.index + gasit[0].lastIndexOf('fn ')) + 1
    const spatiu = /^[ \t]*/u.exec(sursa.slice(rand))[0]
    const capat = sursa.indexOf(`\n${spatiu}}`, rand)
    const semnatura = sursa.indexOf('{', rand)
    const corp = sursa.slice(semnatura + 1, capat < semnatura ? sursa.indexOf('\n', semnatura) : capat)
      .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, '')
    const false_ = (corp.match(/\bassert!\s*\(\s*true\s*(?:\|\||[,)])|\bassert!\s*\([^;]*[\w)\]]\s*\|\|\s*true\s*(?:\)\s*;|,\s*")/gu) ?? []).length
    const toate = [...corp.matchAll(/\b(\w+)!?\s*[({[]/gu)].filter(([, n]) => VERIFICA.test(n)).length
    const chemate = new Set([...corp.matchAll(/(?<![.\w])([a-z_]\w*)\s*\(/gu)].map(([, n]) => n))
    teste.set(gasit[1], { reale: Math.max(0, toate - false_), false: false_, chemate })
  }
  return teste
}

export const verificari = (fisier, sursa) => fisier.endsWith('.rs') ? verificariRust(sursa) : verificariJs(fisier, sursa)

/** Testele cu același nume care și-au pierdut verificările între cele două versiuni ale unui fișier. */
export function golite(fisier, inainte, acum) {
  const vechi = verificari(fisier, inainte), probleme = []
  for (const [test, n] of verificari(fisier, acum)) {
    const v = vechi.get(test)
    if (!v) continue
    const mutate = [...n.chemate].some(f => !v.chemate.has(f))
    if (n.false > v.false) probleme.push({ identitate: `${fisier}::${test}`, ce: 'are o verificare mereu adevărată' })
    else if (v.reale > 0 && n.reale === 0 && !mutate) probleme.push({ identitate: `${fisier}::${test}`, ce: `avea ${v.reale} verificări, acum niciuna` })
  }
  return probleme
}

function main(argv) {
  const opt = cheie => { const i = argv.indexOf(cheie); return i >= 0 ? argv[i + 1] : undefined }
  const repo = path.resolve(opt('--repo') ?? fileURLToPath(new URL('../..', import.meta.url)))
  const cerut = opt('--fata-de')
  if (!cerut || /^0+$/u.test(cerut)) { console.log('Teste golite: fără bază, nu e cu ce compara.'); return 0 }
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 28, windowsHide: true })
    if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr.trim().split('\n')[0]}`)
    return r.stdout
  }
  const baza = git('merge-base', cerut, 'HEAD').trim()
  const motivate = new Set([...git('log', '--format=%B', `${baza}..HEAD`).matchAll(/^Removes-Test:\s+(.+)\s+—\s+.+$/gimu)].map(([, id]) => id.trim()))
  const fisiere = git('diff', '--name-only', '--no-renames', '--diff-filter=M', baza, 'HEAD').split(/\r?\n/u)
    .filter(f => /\.rs$|\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(f))
  const probleme = fisiere.flatMap(f => golite(f, git('show', `${baza}:${f}`), git('show', `HEAD:${f}`))).filter(p => !motivate.has(p.identitate))
  for (const p of probleme) console.error(`OPRIT: test golit: ${p.identitate} (${p.ce})`)
  console.log(`Teste golite: ${probleme.length}, din ${fisiere.length} fișiere schimbate.`)
  return probleme.length ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)) }
  catch (cauza) { console.error(`OPRIT: teste golite: ${cauza.message}`); process.exitCode = 1 }
}
