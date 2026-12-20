import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import test from 'node:test'
import ts from 'typescript'
import { PLAYLIST_TEST_IDS } from '../../components/ui/test-ids.ts'
import { mountMotionRegression } from '../_helpers/codevalancheMotionRegression.mts'
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from '../_helpers/codevalancheChromiumComponentBundle.mts'

test('the restart approval journey clicks the actual Deny action and invokes it once', async t => {
  const {page,errors}=await mountMotionRegression(t,{
    stubsByModule:{
      'lib/localization/codevalancheStudioLocalization':CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      'app/_components/Spinner':'exports.Spinner=()=>null;',
      'app/studio/_components/AgentWorkingMark':'exports.AgentWorkingMark=()=>null;',
      'app/studio/_components/CodevalancheComputerUseApprovalRow':'exports.CodevalancheComputerUseApprovalRow=()=>null;',
      'hooks/useNowMs':'exports.useNowMs=()=>0;',
    },
    entry:`
      import React from 'react';import{createRoot}from'react-dom/client';
      import{ApprovalRow}from'@/app/studio/_components/CodevalancheResponseTimelineRunRows';
      globalThis.denied=0;globalThis.allowed=0;
      const part={kind:'approval',id:'approval-fixture',approvalId:'native-fixture',scope:'terminal.exec',scopeLabel:'Fixture terminal',riskLabel:'Medium risk',detail:'Fixture write',commandPreview:'fixture',cwd:null,remoteOnly:false};
      createRoot(document.getElementById('root')).render(<ApprovalRow part={part} pendingAction={null} onRunAction={(key,action)=>action()} onApproveOnce={()=>globalThis.allowed++} onDeny={()=>globalThis.denied++}/>);
      globalThis.__ready=true;
    `,
  })
  await page.getByTestId(PLAYLIST_TEST_IDS.approvalDeny).waitFor()
  const file=new URL('../../teste/specs/areas/i.ts',import.meta.url)
  const source=await fs.readFile(file,'utf8')
  const tree=ts.createSourceFile(file.pathname,source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TS)
  const fn=tree.statements.find((node):node is ts.FunctionDeclaration=>ts.isFunctionDeclaration(node)&&node.name?.text==='approvalAfterRestart')
  const calls=fn?.body?.statements.filter(node=>ts.isExpressionStatement(node)&&/\.click\(/u.test(node.getText(tree))&&(/approvalDeny/u.test(node.getText(tree))||/Deny\|Refuză/u.test(node.getText(tree))))??[]
  assert.equal(calls.length,1,'execute the real restart journey Deny click, not a copied locator')
  page.setDefaultTimeout(500)
  const click=new Function('app','ids',`return (async()=>{${calls[0]!.getText(tree)}})()`)
  await click({page},PLAYLIST_TEST_IDS)
  assert.deepEqual(await page.evaluate(()=>({denied:(globalThis as any).denied,allowed:(globalThis as any).allowed})),{denied:1,allowed:0})
  assert.deepEqual(errors,[])
})
