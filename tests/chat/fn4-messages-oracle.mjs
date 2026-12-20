import '../_helpers/declareTestRuntime.mts';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import { registerRepositoryImportResolution } from '../_helpers/sessionTestHelpers.mts';
registerRepositoryImportResolution();
for (const key of ['FN4_NODE_EXECUTABLE', 'FN4_TEST_ROOT', 'CARGO_TARGET_DIR']) {
  if (!process.env[key]) throw new Error(`${key} is required for FN4 differential tests`);
}
const [{createWorkspaceConversationMessageStore},{CodevalancheWorkspaceConversationMessageSchema}] = await Promise.all([
  import('../../lib/codevalanche/workspace/workspaceConversationMessageStore.ts'),
  import('../../lib/codevalanche/workspace/workspaceConversationMessages.ts'),
]);
const input=JSON.parse(await fs.readFile(process.argv[2],'utf8'));
if(input.summaryRaw){const {CodevalancheWorkspaceConversationSummarySchema}=await import('../../lib/codevalanche/workspace/workspaceConversations.ts');process.stdout.write(JSON.stringify(CodevalancheWorkspaceConversationSummarySchema.parse(input.summaryRaw)));process.exit(0);}
const ordinaryPath=value=>{let resolved=path.resolve(value);if(process.platform==='win32'&&resolved[0]==='\\'&&resolved[1]==='\\'&&resolved[2]==='?'&&resolved[3]==='\\'){resolved=resolved.slice(4);if(resolved.startsWith('UNC\\'))resolved='\\\\'+resolved.slice(4);}return resolved;};
const normalizePath=value=>process.platform==='win32'?ordinaryPath(value).toLowerCase():ordinaryPath(value);
const root=ordinaryPath(input.root);
const allowed=normalizePath(process.env.FN4_TEST_ROOT)+path.sep;
const tools=normalizePath(fileURLToPath(new URL('../../.fn4-tools/',import.meta.url)))+path.sep;
if(!allowed.startsWith(tools))throw new Error('FN4_TEST_ROOT must be inside this worktree .fn4-tools');
if (!normalizePath(root).startsWith(allowed)) throw new Error('FN4 oracle root must be inside FN4_TEST_ROOT');
await fs.mkdir(path.join(root,'.creator'),{recursive:true});
const store=createWorkspaceConversationMessageStore({workspaceRoot:root,workspaceId:'w',conversationId:'c',storeId:input.storeId,
  parseMessage:v=>CodevalancheWorkspaceConversationMessageSchema.parse(v),normalizeConversationId:v=>v?.trim()||'default'});
await store.seed(input.messages);
for(const rows of input.actions??[]){await store.update({messageIds:rows.map(row=>row.id),runIds:rows.flatMap(row=>row.runId?[row.runId]:[])},existing=>[...existing,...rows]);}
const messages=await store.readAll();
const files={};
async function walk(dir,relative='') {for(const entry of await fs.readdir(dir,{withFileTypes:true})){const rel=relative?`${relative}/${entry.name}`:entry.name;if(entry.isDirectory())await walk(path.join(dir,entry.name),rel);else if(rel.endsWith('.json')&&!rel.includes('.lock/'))files[rel]=await fs.readFile(path.join(dir,entry.name),'utf8');}}
await walk(root);
process.stdout.write(JSON.stringify({files}));
