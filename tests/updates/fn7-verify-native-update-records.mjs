import assert from 'node:assert/strict'
import fs from 'node:fs'
import { parseCodevalancheDesktopUpdateCheckAudit } from '../../lib/desktop/updates/codevalancheDesktopUpdateCheckAudit.ts'
const entries = parseCodevalancheDesktopUpdateCheckAudit(fs.readFileSync(process.argv[2], 'utf8'))
assert.ok(entries && entries.length >= 1, 'native check audit must verify through the existing TypeScript reader')
process.stdout.write(`${JSON.stringify({ verified: entries.length })}\n`)
