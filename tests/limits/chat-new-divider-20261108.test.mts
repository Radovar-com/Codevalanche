// The "New" line above unread answers (owner, 8 Nov 2026): where it goes, how
// the seen moment is kept, how it is drawn, and that the Coordinator chat and
// the side chat get it from the same transcript rows.
import assert from 'node:assert/strict'
import test from 'node:test'
import {registerHooks} from 'node:module'
import {readFileSync} from 'node:fs'
import ts from 'typescript'
import React from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {registerRepositoryImportResolution} from '../_helpers/sessionTestHelpers.mts'
registerRepositoryImportResolution()
registerHooks({load(url,context,next){if(url.endsWith('.tsx'))return {format:'module',shortCircuit:true,source:ts.transpileModule(readFileSync(new URL(url),'utf8'),{compilerOptions:{jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText};return next(url,context)}})
const marker=await import('../../app/studio/_components/transcript/codevalancheChatNewMarker.ts')
const divider=await import('../../components/ui/labeled-divider.tsx')

const at=(minute:number)=>new Date(Date.UTC(2026,10,8,10,minute)).toISOString()
const turns=[
 {id:'u1',role:'user',createdAt:at(0)},
 {id:'a1',role:'assistant',createdAt:at(1)},
 {id:'u2',role:'user',createdAt:at(5)},
 {id:'a2',role:'assistant',createdAt:at(6)},
 {id:'a3',role:'assistant',createdAt:at(7)},
]
function memoryStorage(seed:Record<string,string>={}){const data=new Map(Object.entries(seed));return {data,getItem:(k:string)=>data.get(k)??null,setItem:(k:string,v:string)=>{data.set(k,String(v))}}}

test('the line goes above the first answer that came after the last look, never above the person\'s own message',()=>{
 assert.equal(marker.firstUnreadCodevalancheChatTurnId(turns,Date.parse(at(2))),'a2')
 assert.equal(marker.firstUnreadCodevalancheChatTurnId(turns,Date.parse(at(6))),'a3')
 assert.equal(marker.firstUnreadCodevalancheChatTurnId(turns,Date.parse(at(7))),null,'everything seen: no line')
 assert.equal(marker.firstUnreadCodevalancheChatTurnId(turns,null),null,'a conversation opened for the first time has no line')
 assert.equal(marker.firstUnreadCodevalancheChatTurnId([{id:'x',role:'assistant',createdAt:'not a date'}],0),null)
 assert.equal(marker.latestCodevalancheChatTurnAt(turns),Date.parse(at(7)))
})

test('the seen moment is kept per conversation and only moves forward',()=>{
 const storage=memoryStorage()
 assert.equal(marker.readCodevalancheChatSeenAt(storage,'coord-1'),null)
 marker.writeCodevalancheChatSeenAt(storage,'coord-1',2000)
 marker.writeCodevalancheChatSeenAt(storage,'coord-1',1000)
 assert.equal(marker.readCodevalancheChatSeenAt(storage,'coord-1'),2000,'an older view never brings old answers back as new')
 assert.equal(marker.readCodevalancheChatSeenAt(storage,'side-7'),null,'the side chat keeps its own moment')
 assert.equal(storage.data.get(marker.CODEVALANCHE_CHAT_SEEN_PREFIX+'coord-1'),'2000')
})

test('storage that is off or broken never breaks the chat',()=>{
 const broken={getItem(){throw new Error('denied')},setItem(){throw new Error('full')}}
 assert.equal(marker.readCodevalancheChatSeenAt(broken,'c'),null)
 assert.doesNotThrow(()=>marker.writeCodevalancheChatSeenAt(broken,'c',5))
 assert.equal(marker.readCodevalancheChatSeenAt(null,'c'),null)
 assert.equal(marker.readCodevalancheChatSeenAt(memoryStorage({[marker.CODEVALANCHE_CHAT_SEEN_PREFIX+'c']:'abc'}),'c'),null)
})

test('the New line is drawn like the handoff line: one thin line each side, label in the middle, in the accent color',()=>{
 const muted=renderToStaticMarkup(React.createElement(divider.LabeledDivider,{label:'Context handoff'}))
 const accent=renderToStaticMarkup(React.createElement(divider.LabeledDivider,{label:'New',tone:'accent','data-testid':'studio-chat-new-divider'}))
 assert.match(accent,/role="separator"/);assert.match(accent,/aria-label="New"/);assert.match(accent,/data-testid="studio-chat-new-divider"/)
 assert.equal((accent.match(/h-px flex-1/g)??[]).length,2,'two lines, like the handoff')
 assert.match(accent,/text-\[var\(--cv-accent\)\]/)
 assert.match(muted,/bg-\[var\(--cv-border-subtle\)\]/,'the muted tone uses the same line color as the handoff divider')
 assert.match(readFileSync(new URL('../../app/studio/_components/CodevalancheStudioHandoffDivider.tsx',import.meta.url),'utf8'),/h-px flex-1 bg-\[var\(--cv-border-subtle\)\]/)
})

test('the Coordinator chat and the side chat both get the line from the shared transcript rows',()=>{
 const rows=readFileSync(new URL('../../app/studio/_components/transcript/CodevalancheStudioTranscriptTurnRows.tsx',import.meta.url),'utf8')
 assert.match(rows,/useCodevalancheChatNewMarkerState\(options\.conversationKey, turns\)/)
 assert.match(rows,/<CodevalancheStudioNewMessagesDivider key=/)
 assert.match(rows,/!newLineShown/,'drawn once, even when steer segments share an id')
 const view=readFileSync(new URL('../../app/studio/_components/CodevalancheStudioChatTranscriptView.tsx',import.meta.url),'utf8')
 assert.match(view,/<CodevalancheStudioTranscriptTurnRows/)
 const text=readFileSync(new URL('../../app/studio/_components/transcript/CodevalancheStudioNewMessagesDivider.tsx',import.meta.url),'utf8')
 assert.match(text,/t\("studio\.chat\.newMessages"\)/,'the word comes from the 17 language bundles, never hardcoded')
})

test('every language has its own word for New',async()=>{
 for(const lang of ['ar','de','en','es','fr','hi','id','it','ja','ko','ptBR','ro','ru','ta','tr','vi','zhHans','zhHant']){
  const source=readFileSync(new URL(`../../lib/localization/bundles/${lang}Studio.ts`,import.meta.url),'utf8')
  const word=source.match(/"studio\.chat\.newMessages": "([^"]+)"/)?.[1]
  assert.ok(word&&word.trim().length>0,lang)
  if(lang!=='en')assert.notEqual(word,'New',lang)
 }
 assert.match(readFileSync(new URL('../../lib/localization/codevalancheStudioLocaleKeys.ts',import.meta.url),'utf8'),/"studio\.chat\.newMessages",/)
})
