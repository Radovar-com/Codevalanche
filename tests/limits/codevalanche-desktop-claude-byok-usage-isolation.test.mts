import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createClaudeCliStreamCollector } from '../../compat/motor-node/retained-claude/lib/desktop/claudeCliStreamCollector.ts'
import { writeCodevalancheDesktopProviderUsage, readCodevalancheDesktopUsageSnapshot } from '../../lib/desktop/codevalancheDesktopUsageStore.ts'
import { CODEVALANCHE_DESKTOP_CLAUDE_CLI_PROVIDER_ID } from '../../compat/motor-node/retained-claude/lib/desktop/codevalancheDesktopClaudeCliAuth.ts'
import { registerRepositoryImportResolution } from '../_helpers/sessionTestHelpers.mts'
registerRepositoryImportResolution()
test('R2 BYOK collector options preserve existing subscription usage',()=>{
 const root=mkdtempSync(path.join(os.tmpdir(),'cv-r2-usage-'))
 try {
  const usageEnv={CODEVALANCHE_DESKTOP_USAGE_STORE_PATH:path.join(root,'usage.json'),CLAUDE_CONFIG_DIR:path.join(root,'empty-claude')}
  const id=CODEVALANCHE_DESKTOP_CLAUDE_CLI_PROVIDER_ID
  writeCodevalancheDesktopProviderUsage(id,{connectionId:'fixture-subscription',lastTurnInputTokens:23,lastTurnOutputTokens:5,fiveHourStatus:'allowed'},usageEnv)
  const collector=createClaudeCliStreamCollector({started(){},stdout(){},stderr(){},evidence(){},exited(){}}, {usageEnv,usageConnectionId:null,planTier:null,publishSubscriptionUsage:false})
  collector.ingestStdout(JSON.stringify({type:'assistant',message:{id:'fixture-message',model:'claude-sonnet-4-6',content:[{type:'text',text:'done'}]}})+'\n')
  collector.ingestStdout(JSON.stringify({type:'result',subtype:'success',result:'done',usage:{input_tokens:700,output_tokens:11,cache_read_input_tokens:0,cache_creation_input_tokens:0}})+'\n')
  collector.finalize({emitDone:false})
  const actual=readCodevalancheDesktopUsageSnapshot(usageEnv)[id]
  assert.equal(actual?.lastTurnInputTokens,23,JSON.stringify(actual))
 } finally {rmSync(root,{recursive:true,force:true})}
})
