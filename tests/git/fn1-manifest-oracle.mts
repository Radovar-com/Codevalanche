import '../_helpers/declareTestRuntime.mts'
import fs from 'node:fs/promises'
import { z } from 'zod'
import { CodevalancheWorkspaceManifestSchema as schema,CreateCodevalancheWorkspaceRequestSchema as createRequest } from '../../lib/codevalanche/workspace/schemas/manifest.ts'
const base:any={id:'cws_manifest_fixture',tenantId:'local-dev',ownerId:'local-user',name:'Manifest fixture',slug:'manifest-fixture',templateId:'general_code_project',brief:null,fidelityMode:'exact',intakeCreatedAt:null,createdAt:'2026-10-28T00:00:00.000Z',updatedAt:'2026-10-28T00:00:00.000Z',rootDir:'$ROOT',gitInitialized:false,gitManagement:'codevalanche',latestCommitSha:null,projectContextId:null}
const cases:any[]=[]
function capture(name:string,raw:any){const result=schema.safeParse(raw);cases.push({name,raw,...result.success?{normalized:result.data}:{issues:result.error.issues}})}
capture('current',base)
const minimal=structuredClone(base);for(const key of ['tenantId','ownerId','templateId','brief','fidelityMode','intakeCreatedAt','gitManagement','latestCommitSha','projectContextId'])delete minimal[key];capture('legacy-defaults-and-absence',minimal)
for(const[name,value]of [['legacy-stack','old_next_template'],['number',42],['null',null],['object',{legacy:true}],['array',[]]])capture('template-'+name,{...base,templateId:value})
capture('legacy-creator-management',{...base,gitManagement:'creator'})
capture('external-management',{...base,gitManagement:'external_read_only'})
capture('reference-trims-and-null',{...base,name:'\ufeff  Name \ufeff',primarySource:'src_figma',selectedDemoReference:'  demo  ',imageReference:null,figmaReference:' '+(' '.repeat(2400))+'f '+(' '.repeat(2400)),specReference:' spec ',startRequestId:' csr_valid_token123 ',reservedRole:'projectless_task',lifecycle:'creating',unknownMetadata:{kept:false}})
capture('nullable-optional-fields',{...base,primarySource:null,selectedDemoReference:null,imageReference:null,figmaReference:null,specReference:null,startRequestId:null,reservedRole:null})
capture('references-at-utf16-limit',{...base,imageReference:'🌍'.repeat(500),figmaReference:'🌍'.repeat(1000)})
capture('reference-at-actual-codepoint-limit',{...base,imageReference:'🌍'.repeat(1000)})
capture('name-at-actual-codepoint-limit',{...base,name:'🌍'.repeat(120)})
capture('name-js-trim-preserves-nel',{...base,name:'\u0085Name\u0085',imageReference:'\u0085image\u0085'})
capture('brief-nullable-string',{...base,brief:'preserve plain text'})
capture('reference-over-actual-codepoint-limit',{...base,imageReference:'🌍'.repeat(1001)})
for(const field of ['id','tenantId','ownerId','name','slug','brief','rootDir','projectContextId','latestCommitSha','primarySource','reservedRole','lifecycle','selectedDemoReference','imageReference','figmaReference','specReference','startRequestId','intakeCreatedAt','createdAt','updatedAt','gitInitialized','gitManagement','fidelityMode'])capture('wrong-type-'+field,{...base,[field]:field==='gitInitialized'?'false':42})
for(const[field,value]of [['ownerId',null],['ownerId',''],['primarySource','src_invented'],['reservedRole','invented_role'],['lifecycle',null],['gitManagement',null],['gitManagement','external'],['fidelityMode','unknown'],['fidelityMode',null],['brief',{}],['latestCommitSha','short'],['projectContextId',''],['name',' \ufeff '],['startRequestId','not-an-attempt'],['createdAt','2026-10-28T00:00:00+00:00'],['intakeCreatedAt','bad'],['updatedAt','2026-10-28T00:00:60Z'],['imageReference','🌍'.repeat(501)],['selectedDemoReference','x'.repeat(1001)],['figmaReference','x'.repeat(2001)],['specReference','x'.repeat(1001)]] as const)capture('invalid-'+field+'-'+cases.length,{...base,[field]:value})
for(const raw of [null,[],42])capture('nonobject-'+cases.length,raw)
await fs.writeFile('tests/git/fn1-manifest-oracle.json',JSON.stringify(cases,null,2)+'\n')
const contract=z.toJSONSchema(schema,{io:'input',unrepresentable:'any',target:'draft-7'})
function nullable(v:any){if(!v||typeof v!=='object')return;if(v.anyOf?.length===2&&v.anyOf.some((s:any)=>s.type==='null'))v['x-nullable']=true;for(const value of Object.values(v))nullable(value)}nullable(contract)
await fs.writeFile('desktop/native/rust/codevalanche-projects/src/manifest_schema.rs','// Generated from the retained manifest Zod schema by tests/git/fn1-manifest-oracle.mts.\n// Input preprocessing is implemented explicitly in manifest_validation.rs.\npub const SCHEMA:&str=r###"'+JSON.stringify(contract)+'"###;\n')
const requests=[];for(const[name,value]of [['eighty-emoji','🌍'.repeat(80)],['at-limit','🌍'.repeat(120)],['over-limit','🌍'.repeat(121)],['only-bom','\ufeff'],['only-nel','\u0085'],['bom-trim','\ufeff Name \ufeff']] as const){const raw={name:value};const result=createRequest.safeParse(raw);requests.push({name,raw,...result.success?{normalized:result.data}:{issues:result.error.issues}})}await fs.writeFile('tests/git/fn1-manifest-request-oracle.json',JSON.stringify(requests,null,2)+'\n')
console.log(`Captured ${cases.length} actual Node manifest cases and ${requests.length} Unicode request-name cases.`)
