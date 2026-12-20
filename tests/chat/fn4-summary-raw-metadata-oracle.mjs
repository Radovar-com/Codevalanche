import '../_helpers/declareTestRuntime.mts'
import fs from 'node:fs'
import path from 'node:path'
import {registerRepositoryImportResolution} from '../_helpers/sessionTestHelpers.mts'
registerRepositoryImportResolution()
const input=JSON.parse(fs.readFileSync(0,'utf8'))
for(const key of ['FN4_NODE_EXECUTABLE','FN4_TEST_ROOT','CARGO_TARGET_DIR'])if(!process.env[key])throw new Error(`${key} required`)
process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR=path.join(process.env.FN4_TEST_ROOT,'raw-summary-oracle-profile')
process.env.CODEVALANCHE_WORKSPACE_ROOT=path.join(process.env.FN4_TEST_ROOT,'raw-summary-oracle-workspaces')
const {CodevalancheWorkspaceConversationSummarySchema}=await import('../../lib/codevalanche/workspace/workspaceConversations.ts')
const parsed=CodevalancheWorkspaceConversationSummarySchema.safeParse(JSON.parse(input.raw))
process.stdout.write(JSON.stringify(parsed.success?{valid:true,raw:JSON.stringify(parsed.data),document:JSON.stringify({workspaceId:parsed.data.workspaceId,conversations:[parsed.data]},null,2)+'\n'}:{valid:false}))
