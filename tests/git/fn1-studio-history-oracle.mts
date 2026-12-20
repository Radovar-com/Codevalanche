import fs from 'node:fs/promises'
import { z } from 'zod'
import { CodevalancheWorkspaceAgentLoopRunSchema,CodevalancheWorkspaceAgentLoopHistorySchema } from '../../lib/codevalanche/workspace/schemas/agent-loop.ts'
import { CodevalancheWorkspaceAgentToolHistoryEntrySchema,CodevalancheWorkspaceAgentToolHistorySchema } from '../../lib/codevalanche/workspace/schemas/agent.ts'
import { CodevalancheWorkspaceActivitySchema } from '../../lib/codevalanche/workspace/schemas/history.ts'
import { CodevalancheWorkspaceAssistantHistorySchema } from '../../lib/codevalanche/workspace/schemas/assistant.ts'
const schemas={loops:z.object({workspaceId:z.string().min(1),runs:z.array(CodevalancheWorkspaceAgentLoopRunSchema)}),tools:z.object({workspaceId:z.string().min(1),entries:z.array(CodevalancheWorkspaceAgentToolHistoryEntrySchema)}),activity:CodevalancheWorkspaceActivitySchema,archive:z.array(z.object({conversationId:z.string().min(1).max(96),projectId:z.string(),deletedAt:z.string().datetime(),runIds:z.array(z.string())})),assistant:CodevalancheWorkspaceAssistantHistorySchema}
const compiled=Object.fromEntries(Object.entries(schemas).map(([k,s])=>[k,z.toJSONSchema(s,{unrepresentable:'any',target:'draft-7',io:'input'})]))
function link(s:any,j:any){if(!s||!j)return;const d=s._zod.def;if(['optional','prefault','default','readonly'].includes(d.type)){link(d.innerType,j);return}j['x-zod-kind']=d.type;if(d.type==='nullable'){j['x-nullable']=true;link(d.innerType,j.anyOf?.find((s:any)=>s.type!=='null'));}if(d.type==='object')for(const[k,c]of Object.entries(d.shape))link(c,j.properties?.[k]);if(d.type==='array')link(d.element,j.items);if(d.type==='union'){if(d.discriminator)j['x-discriminator']=d.discriminator;d.options.forEach((s:any,i:number)=>link(s,j.anyOf?.[i]??j.oneOf?.[i]));}if(d.type==='record')link(d.valueType,j.additionalProperties)}
for(const[k,s]of Object.entries(schemas))link(s,compiled[k])
function annotate(v:any,key=''){if(!v||typeof v!=='object')return;if(v.properties?.launchId&&v.properties?.capturedAt&&v.properties?.allowedOrigin){v.properties.capturedAt['x-native-refinement']='canonical-iso';v.properties.allowedOrigin['x-native-refinement']='loopback-origin'}for(const [k,c] of Object.entries(v))annotate(c,k)}
annotate(compiled)
const source='// Generated from retained Node/Zod schemas by tests/git/fn1-studio-history-oracle.mts.\n// Full nested reader contracts; product validation executes exclusively in Rust.\npub const SCHEMAS: &str = r###"'+JSON.stringify(compiled)+'"###;\n'
await fs.writeFile('desktop/native/rust/codevalanche-projects/src/studio_history_schema.rs',source)
const now='2026-10-28T00:00:00.000Z'
const run={id:'r',workspaceId:'fixture',prompt:'Hi',summary:'done',status:'completed',modelId:'model',fallbackUsed:false,changedPaths:[],steps:[],readiness:{overallStatus:'warn',readyForDeveloperReview:false,readyForZipHandoff:false,blockingCount:0,warningCount:0},startedAt:now,completedAt:now,durationMs:1}
const history=(r:any)=>({workspaceId:'fixture',runs:[r]})
const cases:any[]=[]
function capture(name:string,schema:any,raw:any){const p=schema.safeParse(raw);cases.push({name,kind:schema===CodevalancheWorkspaceAgentLoopHistorySchema?'loops':schema===CodevalancheWorkspaceAgentToolHistorySchema?'tools':'activity',raw,...p.success?{normalized:p.data}:{issues:p.error.issues,error:p.error.message}})}
capture('minimal-valid-defaults',CodevalancheWorkspaceAgentLoopHistorySchema,history(run))
const absent=structuredClone(run);delete absent.readiness;capture('missing-readiness',CodevalancheWorkspaceAgentLoopHistorySchema,history(absent))
capture('invalid-nested-readiness',CodevalancheWorkspaceAgentLoopHistorySchema,history({...run,readiness:{...run.readiness,overallStatus:'invented',blockingCount:-1}}))
capture('invalid-prompt-context',CodevalancheWorkspaceAgentLoopHistorySchema,history({...run,promptContext:{truncations:'wrong'}}))
capture('legacy-readiness-defaults',CodevalancheWorkspaceAgentLoopHistorySchema,history({...run,readiness:{overallStatus:'pass',blockingCount:0,warningCount:0}}))
capture('unavailable-tool-step-filter',CodevalancheWorkspaceAgentLoopHistorySchema,history({...run,steps:[{toolName:'retired_tool'}]}))
capture('strict-preview-refinements',CodevalancheWorkspaceAgentLoopHistorySchema,history({...run,steps:[{invocationId:'i',toolName:'read_file',status:'success',summary:'done',changedPaths:[],durationMs:1,previewEvidence:{launchId:'l',evidenceSequence:1,capturedAt:'2026-10-28T00:00:00Z',allowedOrigin:'https://localhost',consoleErrorCount:0,networkFailureCount:0,unexpected:true}}]}))
capture('valid-ipv6-preview-origin',CodevalancheWorkspaceAgentLoopHistorySchema,history({...run,steps:[{invocationId:'i',toolName:'read_file',status:'success',summary:'done',changedPaths:[],durationMs:1,previewEvidence:{launchId:'l',evidenceSequence:1,capturedAt:now,allowedOrigin:'http://[::1]:4132',consoleErrorCount:0,networkFailureCount:0}}]}))
capture('deep-optional-finalization',CodevalancheWorkspaceAgentLoopHistorySchema,history({...run,finalization:{status:'pass'}}))
capture('fractional-duration',CodevalancheWorkspaceAgentLoopHistorySchema,history({...run,durationMs:1.5}))
capture('unsafe-integer-duration',CodevalancheWorkspaceAgentLoopHistorySchema,history({...run,durationMs:9007199254740992}))
capture('invalid-nullable-enum',CodevalancheWorkspaceAgentLoopHistorySchema,history({...run,reasoningEffort:42}))
capture('invalid-root',CodevalancheWorkspaceAgentLoopHistorySchema,null)
capture('invalid-nested-array',CodevalancheWorkspaceAgentLoopHistorySchema,history({...run,promptContext:{truncations:[{section:'s',removedCount:1.5,totalTokens:-1,budgetTokens:0}]}}))
const tool={id:'t',workspaceId:'fixture',toolName:'read_file',status:'success',summary:'read',writeAccess:false,changedPaths:[],startedAt:now,completedAt:now,durationMs:0}
capture('valid-tool',CodevalancheWorkspaceAgentToolHistorySchema,{workspaceId:'fixture',entries:[tool,{toolName:'retired_tool'}]})
capture('invalid-tool-time',CodevalancheWorkspaceAgentToolHistorySchema,{workspaceId:'fixture',entries:[{...tool,completedAt:'bad'}]})
capture('invalid-activity-nested-change',CodevalancheWorkspaceActivitySchema,{workspaceId:'fixture',entries:[{id:'a',workspaceId:'fixture',source:'file_save',actor:'user',summary:'saved',fileChanges:[{path:'x',changeType:'invented'}],turnId:null,createdAt:now}]})
await fs.writeFile('tests/git/fn1-studio-history-oracle.json',JSON.stringify(cases,null,2)+'\n')
const patterns=new Set<string>();const kinds=new Set<string>();function collect(v:any){if(!v||typeof v!=='object')return;if(v.pattern)patterns.add(v.pattern);if(v['x-zod-kind'])kinds.add(v['x-zod-kind']);for(const c of Object.values(v))collect(c)}collect(compiled);console.log(JSON.stringify({cases:cases.length,schemaBytes:source.length,patterns:[...patterns],kinds:[...kinds]},null,2))
