import ts from 'typescript'
import path from 'node:path'
import { readFileSync } from 'node:fs'

const root = path.resolve(import.meta.dirname, '../..')
const config = JSON.parse(readFileSync(path.join(root, 'tsconfig.json'), 'utf8'))
const converted = ts.convertCompilerOptionsFromJson(config.compilerOptions, root)
if (converted.errors.length) throw new Error('Opțiunile proiectului nu au putut fi citite pentru verificarea runnerului.')
const options = { ...converted.options, incremental: false, tsBuildInfoFile: undefined, noEmit: true }
const files = ['teste/playwright.config.ts', 'teste/fixtures/installed.ts', 'teste/reporters/romanian.ts'].map(file => path.join(root, file))
const program = ts.createProgram(files, options)
const diagnostics = files.flatMap(file => {
  const source = program.getSourceFile(file)
  if (!source) throw new Error('Lipsește un fișier al runnerului.')
  return [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)]
})
if (diagnostics.length) {
  console.error(ts.formatDiagnosticsWithColorAndContext(diagnostics, { getCurrentDirectory: () => root, getCanonicalFileName: file => file, getNewLine: () => '\n' }))
  process.exitCode = 1
} else console.log('PASS: diagnostice de tipuri numai pentru config, fixture și reporter; opțiunile proiectului, fără emit/cache.')
