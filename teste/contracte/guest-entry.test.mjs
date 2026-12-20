import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import ts from 'typescript'
import {expect} from '@playwright/test'
import {PLAYLIST_TEST_IDS as ids} from '../../components/ui/test-ids.ts'

// Compile these exact production functions unchanged, without loading unrelated
// provider/file journey dependencies. The Page/Locator transport below is synthetic.
const source=await fs.readFile(new URL('../lib/user-journeys.ts',import.meta.url),'utf8')
const ast=ts.createSourceFile('user-journeys.ts',source,ts.ScriptTarget.Latest,true)
const declarations=ast.statements.filter(node=>(ts.isFunctionDeclaration(node)&&['enterGuest','health'].includes(node.name?.text))||(ts.isVariableStatement(node)&&node.declarationList.declarations.some(d=>d.name.getText(ast)==='object')))
assert.equal(declarations.length,3)
const compiled=ts.transpileModule(declarations.map(node=>node.getText(ast)).join('\n'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText
const {enterGuest}=new Function('exports','expect','ids',compiled+';return {enterGuest};')({},expect,ids)
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no});return{promise,resolve,reject}}

class Locator {
 constructor(page,kind){this._apiName='Locator';this.page=page;this.kind=kind}
 or(){return new Locator(this.page,'entry')}
 first(){return this}
 async isVisible(){return this.kind==='guest'?this.page.guest:this.kind==='sidebar'?this.page.sidebar:false}
 async click(){
  assert.equal(this.kind,'guest');this.page.order.push('click');this.page.clicks++;this.page.guest=false;this.page.sidebar=true;this.page.clicked.resolve()
 }
 async _expect(_expression,options){this.page.expectTimeouts.push(options.timeout);return{matches:this.kind==='entry'?this.page.guest||this.page.sidebar:await this.isVisible(),received:undefined,log:[]}}
}
class Page {
 constructor(guest){this.guest=guest;this.sidebar=true;this.clicks=0;this.generation=1;this.listeners=[];this.order=[];this.expectTimeouts=[];this.clicked=deferred();this.navigation=deferred()}
 getByTestId(id){return new Locator(this,id===ids.guest?'guest':id===ids.sidebar?'sidebar':'onboarding')}
 waitForEvent(event,options){assert.equal(event,'domcontentloaded');assert.equal(options.timeout,30000);this.order.push('wait');this.listeners.push(event);return this.navigation.promise}
 loaded(){this.generation++;this.navigation.resolve()}
}
const appFor=page=>({page,pulse:async()=>({testMode:true,profile:'creator-desktop-test'})})

test('Guest entry keeps the first setup mutation behind the new document, exactly once',async()=>{
 const page=new Page(true),writes=[];let finished=false
 const entry=enterGuest(appFor(page)).then(()=>{writes.push({generation:page.generation});finished=true})
 await page.clicked.promise;await new Promise(resolve=>setImmediate(resolve))
 assert.equal(finished,false,'visible sidebar in the departing document is not an admitted Guest entry')
 assert.equal(writes.length,0,'native-setup must never start in the document scheduled for Guest reload')
 assert.deepEqual(page.listeners,['domcontentloaded'],'navigation must be registered before the Guest click')
 assert.deepEqual(page.order,['wait','click'])
 page.loaded();await entry
 assert.deepEqual(writes,[{generation:2}]);assert.equal(page.clicks,1)
 assert.ok(page.expectTimeouts.every(timeout=>timeout===30000))
})

test('an already-Guest sidebar neither clicks nor awaits another navigation',async()=>{
 const page=new Page(false),writes=[];await enterGuest(appFor(page));writes.push(page.generation)
 assert.equal(page.clicks,0);assert.deepEqual(page.listeners,[]);assert.deepEqual(writes,[1])
})

test('a refused Guest navigation propagates without replaying the click or setup mutation',async()=>{
 const page=new Page(true),failure=new Error('synthetic navigation refusal');let writes=0
 const entry=enterGuest(appFor(page)).then(()=>{writes++})
 await page.clicked.promise;assert.equal(page.listeners.length,1,'the handoff must await navigation before proceeding')
 const rejected=assert.rejects(entry,error=>error===failure);page.navigation.reject(failure);await rejected
 assert.equal(page.clicks,1);assert.equal(writes,0)
})
