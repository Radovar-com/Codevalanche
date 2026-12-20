import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import ts from 'typescript'
test('profile refresh error keeps the previous payload only for the same signed-in subject',()=>{
 const f='app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx',sf=ts.createSourceFile(f,fs.readFileSync(f,'utf8'),99,true,4)
 let expr='';function visit(n:ts.Node){if(ts.isVariableDeclaration(n)&&n.name.getText(sf)==='currentProfilePayload')expr=n.initializer!.getText(sf);ts.forEachChild(n,visit)}visit(sf)
 const fn=new Function('profileResource','session','retainedProfilePayload','codevalancheProfilePayloadMatchesSubject',ts.transpileModule('return ('+expr+')',{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText)
 const previous={tenantId:'t',userId:'a',snapshot:{kind:'ready'}}
 const matches=(p:any,s:any)=>p.userId===s.userId
 assert.equal(fn({state:'error',message:'offline'},{userId:'a'},previous,matches),previous)
 assert.equal(fn({state:'error',message:'offline'},{userId:'b'},previous,matches),null)
})
