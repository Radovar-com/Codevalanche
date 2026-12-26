// Schema gate (INVENTAR §12.5): one conversation summary with EVERY key the
// real TS schema declares, set to a non-default value, parsed by the real
// schema. The Rust ledger must read and rewrite it byte for byte.
// When the TS schema gains a key this oracle fails until FULL_ROW sets it
// (and the Rust ledger keeps it): that is the point.
import '../_helpers/declareTestRuntime.mts'
import fs from 'node:fs'
import path from 'node:path'
import {registerRepositoryImportResolution} from '../_helpers/sessionTestHelpers.mts'
registerRepositoryImportResolution()
// `--write` regenerates the committed vector.
const write=process.argv.includes('--write')
const input=write?{workspaceId:'__WORKSPACE_ID__'}:JSON.parse(fs.readFileSync(0,'utf8'))
if(write&&!process.env.FN4_TEST_ROOT)process.env.FN4_TEST_ROOT=fs.mkdtempSync(path.join((await import('node:os')).tmpdir(),'fn4-schema-gate-'))
for(const key of ['FN4_TEST_ROOT'])if(!process.env[key])throw new Error(`${key} required`)
process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR=path.join(process.env.FN4_TEST_ROOT,'schema-gate-oracle-profile')
process.env.CODEVALANCHE_WORKSPACE_ROOT=path.join(process.env.FN4_TEST_ROOT,'schema-gate-oracle-workspaces')
const {CodevalancheWorkspaceConversationSummarySchema:schema}=await import('../../lib/codevalanche/workspace/workspaceConversations.ts')
const shape=(schema.in??schema._zod.def.in).shape
const keys=Object.keys(shape)
const workspaceId=input.workspaceId
const FULL_ROW={
  id:'cwc_schema_gate',workspaceId,title:'Every key',titleSource:'generated',pinned:true,archived:true,
  createdAt:'2026-10-29T00:00:00.000Z',updatedAt:'2026-10-29T01:00:00.000Z',
  lastRunId:'run_last',lastActivityId:'act_1',lastActivityOrder:'0001',lastRunFailed:true,readAt:'2026-10-29T00:30:00.000Z',
  modelId:'anthropic:claude-opus',
  modelPreference:{modelChoice:{connectionId:'anthropic',driverId:'anthropic',modelId:'claude-opus'},reasoningEffort:'high'},
  coordinatorIntent:{admittedRunId:'run_admitted'},
  reasoningEffort:'high',permissionMode:'acceptEdits',
  automationProvenance:{version:1,automationId:'auto_1',kind:'dedicated'},
  internalVoiceParentConversationId:'cwc_parent',
  sideChat:true,
  lastReplyRecap:'Fixed the export button; tests pass.',
  archiveRecord:{archivedAt:'2026-10-29T02:00:00.000Z',reason:'auto_inactive',inactiveDays:14,originWorkspaceId:workspaceId,originWorkspaceName:'Origin',originWorkspaceRootDir:'/tmp/origin',originProjectless:true},
  archivedWithProject:'2026-10-29T02:00:00.000Z',
  projectlessTaskBinding:{conversationId:'cwc_schema_gate',workspaceId,workspaceRootDir:'/tmp/origin',managed:true},
  deletedAt:null,
  forkedFromConversationId:'cwc_source',forkedFromRunId:'run_source',forkedFromMessageId:'msg_source',forkedAt:'2026-10-28T23:00:00.000Z',
}
const missing=keys.filter(key=>!(key in FULL_ROW))
const extra=Object.keys(FULL_ROW).filter(key=>!keys.includes(key))
if(missing.length||extra.length)throw new Error(`schema gate: TS conversation summary schema changed (missing in FULL_ROW: ${missing.join(',')||'-'}; no longer declared: ${extra.join(',')||'-'}). Set the new key in FULL_ROW, make the Rust ledger keep it (codevalanche-conversations/src/conversations/mod.rs), and re-run fn4-summary-raw-metadata.`)
// Shuffled source order plus a key the schema does not declare: the schema
// reorders to its shape and strips the stranger.
const source=Object.fromEntries([...Object.entries(FULL_ROW)].reverse())
source.notInSchema={kept:false}
const rows=[source,...(input.others??[])].map(row=>schema.parse(row))
if(write)fs.writeFileSync(new URL('../fixtures/conversation-summary-full-row-node.json',import.meta.url),JSON.stringify({generatedBy:'tests/chat/fn4-summary-schema-gate-oracle.mjs',schema:'lib/codevalanche/workspace/workspaceConversations.ts CodevalancheWorkspaceConversationSummarySchema',keys,source:JSON.stringify(source),raw:JSON.stringify(rows[0])},null,2)+'\n')
else process.stdout.write(JSON.stringify({keys,source:JSON.stringify(source),raw:JSON.stringify(rows[0]),document:JSON.stringify({workspaceId,conversations:rows},null,2)+'\n'}))
