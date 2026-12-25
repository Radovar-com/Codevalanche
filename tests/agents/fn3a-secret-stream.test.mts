import '../_helpers/codevalancheTestSandboxIsolate.mts'
import assert from "node:assert/strict"
import {spawnSync} from "node:child_process"
import path from "node:path"
import test from "node:test"
import {nativeBinary} from './fn3a-live-support.mts'
import {CodevalancheSecretTextStream} from "../../lib/agent/codevalancheSecretLikeTextStream.ts"
import {CodexRawTextContext} from "../../lib/desktop/codexAssistantTextAssembly.ts"
const units=(s:string)=>Array.from({length:s.length},(_,i)=>s.charCodeAt(i))
function reference(chunks:string[],known:string[]){const source=new CodexRawTextContext(),stream=new CodevalancheSecretTextStream(source,known);let start=0;const outputs=chunks.map(chunk=>{source.add(chunk,"");const out=units(stream.push(start,chunk));start+=chunk.length;return out});const finish=units(stream.finish());const edits=stream.edits().map(edit=>({start:edit.start,end:edit.end,text:units('text'in edit?edit.text:edit.readText())}));stream.release();return {outputs,finish,edits}}
function native(chunks:string[],known:string[]){const result=spawnSync(nativeBinary(path.join(process.env.CARGO_TARGET_DIR!,'debug','examples'),'fn3a-secret-stream-probe'),[],{input:JSON.stringify({chunks:chunks.map(units),known}),encoding:"utf8",windowsHide:true,maxBuffer:16*1024*1024,timeout:15000});assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout)}
const samples=[
 "ordinary prose src/lib/a.ts https://example.test/raw 401 false-id","    ordinary next",'{"id":"plain","status":200}',
 'OPENAI_API_KEY=false-r08-value\nPORT=3000','PASSWORD="false-value ordinary-tail"\nPORT=3000','PASSWORD="false-value ordinary-tail',
 'sk-r08false-value','ghp_r08false-value','sk-etch of src/lib/a.ts','sk-',
 'if token == "abc":','token = await getToken()','token = getToken()','api_key = self.api_key','SECRET = None','API_KEY=$OPENAI_API_KEY',
 'const pick = (token) => token','assert TOKEN <= limit','password = os.environ["PW"]','TOKEN = config.auth.token','token=>token','TOKEN =~ /x/',
 'API_KEY=r08-false-value','DB_PASSWORD=Xy7{kq]9Lm','PASSWORD=p@ss(w0rd)2026','API_KEY=$3cr3tV4lue','PASSWORD=!ChangeMe123 tail','PASSWORD=john.doe1985','TOKEN=*hunter2*','STRIPE_SECRET=whsec.live.abc;x',
 'PASSWORD=~hunter2','TOKEN==fixtureEqualsValue','SECRET=>fixtureGreaterValue','PASSWORD=`hunter2Secret`','PASSWORD=hunter2 (rejected by server)','TOKEN=abc123xyz - expired',
 'export GITHUB_TOKEN=hunter2token && git push','API_KEY=$Summer2026','SECRET=user.s3cr3tvalue','self.password = password','this.token = token;','api_key = apiKey','OPENAI_API_KEY = openai_api_key',
 'token = isAdmin ? adminToken : userToken','password = a + b','secret = left == right','token = first || second','password = hunter2','password = hunter2 # note','PASSWORD=hunter2;x','token = abc123 tail',
 '- export the key sk-abcdefghijklmnop\n- restart the server','key ghp_abcdefghijklmnop\n\nParagraph two',
 '{"401":"ordinary","status":401,"seq":900719925474099312345,"message":"cred 401 rejected","escaped":"\\u0034\\u0030\\u0031"}',
 '{"id":"plain", invalid ordinary','{"api_key":"abc","secret":"hello"}', '😀 TOKEN=abc123\nordinary 🦀',
]
for(const sample of samples)for(const size of [1,7,Math.max(1,sample.length)])test(`secret stream exact pushes and edits size${size}: ${sample.slice(0,38)}`,()=>{
 const chunks=[];for(let i=0;i<sample.length;i+=size)chunks.push(sample.slice(i,i+size));const known=sample.includes('"401"')?["401"]:[];assert.deepEqual(native(chunks,known),reference(chunks,known))
})
for(const [known,chunks]of [[['opaque-r08-key'],['ordinary opaque-','r08-key 401']], [['API_KEY'],['API_','KEY=false-value']], [['abc'],['abc','def']], [['opaque-unrelated-key'],['{"id":"plain",','"status":200}']]] as [string[],string[]][])test(`secret stream known-context ${known}`,()=>assert.deepEqual(native(chunks,known),reference(chunks,known)))
const structured=[
 ['{"id":"plain",',' invalid ordinary'],[' \t','  ordinary'],['PASSWORD=\\"abc123 tail','\\" next'],['PASSWORD="a\\"b secret','" end'],
 ['{"text":"TOKEN=\\"hello secret\\"","n":1e400}'],['{"API_KEY":"key name preserved","text":"opaque-key","nested":[true,null,false,0,-1.3e-4]}'],
 ['{"text":"\\u006fpaque-key","path":"a/b"}\nTOKEN=secret'],['[0,1,2,{"text":"sk-r08falsevalue"}] ordinary'],
 ['{"text":"value"','oops'],['{"number":01}'],['{"number":1.}'],['{"number":1e+}'],['{"escape":"\\q"}'],
 ['ababa','baba'],[' ',' leading-key tail'],['{"x":"a","y":"b"}\r\n','next'],['TOKEN=\\','unquoted body'],
] as string[][]
for(const [index,chunks]of structured.entries())for(const known of [[],['opaque-key'],[' leading-key'],['aba','bab']])test(`secret stream structured${index} keys${known.join('/')}`,()=>assert.deepEqual(native(chunks,known),reference(chunks,known)))
// Every native credential shape, split at every point: both sides hold and hide it alike.
const digits = '1234567890'
const letters = 'ABCDEFGHIJKLMNOP'
const alphabet = 'abcdefghijklmnopqrstuvwxyz'
const longSample = alphabet + '0123456789'
const vendor=[
  `github_pat_11${letters.slice(0,7)}0123456789_abcdef`,
  `gho_${alphabet.slice(0,20)}`, `glpat-${alphabet.slice(0,20)}`,
  `xoxb-${digits}-abcdef`, `AKIA${letters}2`, `ASIA${letters}Q`,
  `hf_${alphabet}12345`, `sk_live_${alphabet.slice(0,16)}`,
  `rk_live_${alphabet.slice(0,16)}`, `npm_${longSample}`,
]
for(const secret of vendor)test(`secret stream vendor shape at every split: ${secret.slice(0,12)}`,()=>{
 const text=`key ${secret} end`
 for(let split=1;split<text.length;split+=1){const chunks=[text.slice(0,split),text.slice(split)];assert.deepEqual(native(chunks,[]),reference(chunks,[]),`split ${split}`)}
 const chars=[...text];const result=reference(chars,[]);assert.deepEqual(native(chars,[]),result)
 assert.equal(String.fromCharCode(...result.outputs.flat(),...result.finish).includes(secret.slice(0,6)),false)
})
test("secret stream deterministic chunk fuzz preserves every emission and source edit",()=>{
 let seed=0x31a7
 for(let iteration=0;iteration<24;iteration++){
  const sample=samples[(iteration*13+7)%samples.length]!
  const chunks:string[]=[];for(let at=0;at<sample.length;){seed=(Math.imul(seed,1664525)+1013904223)>>>0;const size=1+seed%13;chunks.push(sample.slice(at,at+size));at+=size}
  const known=iteration%3===0?['401','false-value']:[]
  assert.deepEqual(native(chunks,known),reference(chunks,known),`seeded case ${iteration}`)
 }
})
test("secret stream malicious escaped assignment fails closed without panic",()=>{
 const malicious='TOKEN="'+'s'.repeat(1_000_000)+'\\'.repeat(64)
 const result=native([malicious],[])
 const emitted=String.fromCharCode(...result.outputs.flat(),...result.finish)
 assert.ok(emitted.includes('[REDACTED]'))
 assert.equal(emitted.includes('s'.repeat(1000)),false)
})
