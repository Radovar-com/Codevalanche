// Suport pentru testele sintetice. Extragem exclusiv funcțiile pure sau cu
// transport DOM injectat. Nu încărcăm inițializarea spec-ului sau cazurile lui.
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { compileFunction } from 'node:vm'

const incarca = createRequire(import.meta.url)
export const ts: typeof import('typescript') = incarca('typescript')
export const sursa = readFileSync(new URL('./proba-chat-36.spec.ts', import.meta.url), 'utf8')
export const fisier = ts.createSourceFile('proba-chat-36.spec.ts', sursa, ts.ScriptTarget.Latest, true)
const nume = ['raportInstalare', 'evenimenteMotor', 'urmarireStop', 'masoaraInterval', 'scrieCiorna', 'conversatieActiva', 'deruleaza', 'redaVideo', 'randuriCoada', 'repausStabil']
const functii = fisier.statements.filter(n => ts.isFunctionDeclaration(n) && n.name && nume.includes(n.name.text))
if (functii.length !== nume.length) throw new Error('Lipsesc funcții din proba Chat 36')
const cod = ts.transpileModule(functii.map(n => n.getText(fisier)).join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText
export const { raportInstalare, evenimenteMotor, urmarireStop, masoaraInterval, scrieCiorna, conversatieActiva, deruleaza, redaVideo, repausStabil } =
  compileFunction(cod + '\nreturn { ' + nume.join(',') + ' }', ['expect'])(incarca('@playwright/test').expect)
