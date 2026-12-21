import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readCensus } from '../super-regression/lib/census.mjs'
import { exceptionHistory } from './exception-history.mjs'
import { addedExceptions, findWarnings, inventory } from './test-organization.mjs'

export function inspectOrganization(root) {
  // The census adapter reads through a file. A large JSON report can be
  // truncated when the census process exits with a pipe still buffered.
  const { raw } = readCensus({ root })
  const covered = new Set(raw.coveredTestFiles.map(row => row.file))
  const report = inventory(root, { details: false })
  const read = file => JSON.parse(readFileSync(path.join(root, file), 'utf8'))
  const exceptions = read('scripts/testing/organization-exceptions.json')
  // The private repository kept its first exception list under audit/; the public one starts from the list it shipped with.
  const initial = existsSync(path.join(root, 'audit/ASTRA-113/exceptions-initial.json'))
    ? read('audit/ASTRA-113/exceptions-initial.json') : exceptions
  const history = exceptionHistory(root, initial)
  if (!history.verified) throw new Error('Lipsește istoricul excepțiilor de organizare.')
  const additions = addedExceptions(history.allowed, exceptions)
  if (additions.length) throw new Error(`Excepții noi de organizare: ${additions.join(', ')}`)
  const warnings = findWarnings(report, { covered, exceptions })
  return { warnings, exceptions }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { warnings, exceptions } = inspectOrganization(path.resolve(import.meta.dirname, '../..'))
  for (const warning of warnings) console.warn(warning.message)
  console.log(`Organizarea testelor: ${warnings.length} avertismente, ${exceptions.length} excepții istorice. CI verifică fiecare identificator față de inventar.`)
}
