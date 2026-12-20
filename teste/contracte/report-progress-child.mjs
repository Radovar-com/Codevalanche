// Pure reporter lifecycle fixture. No browser, app or real P1 test is run.
import fs from 'node:fs/promises'
import path from 'node:path'
import RomanianReporter from '../reporters/romanian.ts'
import { ensureRunStage } from '../lib/report-files.mjs'

const run = await ensureRunStage()
const evidence = path.join(run.stage, 'contract-evidence.txt')
await fs.writeFile(evidence, 'Reporter contract evidence; no installed app was executed.\n')
const reporter = new RomanianReporter()
reporter.onBegin({ metadata: { tools: { frameworkContract: true } } }, { allTests: () => ['T002', 'T011'].map(id => ({ location: { file: `${id}.spec.ts` }, expectedStatus: 'skipped', annotations: [{ type: 'awaiting-data', description: 'Așteaptă date dedicate; declarație de contract.' }] })) })
await reporter.onTestEnd(
  { location: { file: 'T001.spec.ts' }, expectedStatus: 'passed', annotations: [{ type: 'observed', description: 'Contract fixture only; no installed EXE.' }] },
  { status: 'failed', duration: 1, attachments: [{ name: 'Contract evidence', path: evidence }] },
)
process.send?.({ phase: 'test-end-recorded' })
setInterval(() => {}, 1000)
