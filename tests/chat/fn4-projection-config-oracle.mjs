import '../_helpers/declareTestRuntime.mts'
import {registerHooks} from 'node:module'
registerHooks({resolve(s,c,next){if(s.startsWith('@/'))return next(new URL(`../../${s.slice(2)}`,import.meta.url).href,c);return next(s,c)}})
const record={id:'c',workspaceId:'w',modelId:'model\ud800',reasoningEffort:'effort\udfff',permissionMode:'ask\ud800',updatedAt:'2026-10-29T01:00:00.000Z',lastActivityOrder:'order\ud800',lastRunId:'run\udfff'}
const{buildCodevalancheStudioConversationRevision}=await import('../../lib/codevalanche/workspace/workspaceConversationRevision.ts')
process.stdout.write(JSON.stringify({record,modelId:record.modelId,reasoningEffort:record.reasoningEffort,permissionMode:record.permissionMode,revision:buildCodevalancheStudioConversationRevision(record)}))
