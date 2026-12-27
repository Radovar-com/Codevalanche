import assert from 'node:assert/strict'
import test from 'node:test'
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from '../_helpers/codevalancheChromiumComponentBundle.mts'
import { mountMotionRegression } from '../_helpers/codevalancheMotionRegression.mts'

// A file whose older text is not known is still shown, without Keep and Revert: there is nothing
// to go back to, and the engine refuses to remove it.
const ENTRY = `
import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';
import {ChangedFilesCard} from '@/app/studio/_components/CodevalancheStudioChangedFilesCard';
const root=createRoot(document.getElementById('root'));window.__decisions=[];
const noop=()=>{},ok=async()=>({status:'committed'});
const row=(path,extra)=>({path,status:'added',beforeLineCount:0,afterLineCount:1,lineDelta:1,previewLines:[],diffSha256:'a'.repeat(64),...extra,
 hunks:[{id:'hunk_'+(extra?'1':'2').repeat(32),header:'@@ -0,0 +1,1 @@',oldStart:0,oldCount:0,newStart:1,newCount:1,truncated:false,lines:[{type:'add',value:'one'}]}]});
const diffs=[row('known.txt'),row('older.txt',{baselineUnknown:true})];
flushSync(()=>root.render(<ChangedFilesCard id='c' messageId='m' workspaceId='w' conversationId='cwc_1' runId='r' reviewSnapshotId='s' changedPaths={diffs.map(d=>d.path)} changedFiles={[]} changedFileDiffs={diffs} visualDiff={null} collapsed={false} onToggle={noop} onUndo={noop} onReviewFileDecision={noop} onReviewHunkDecision={async(...a)=>{window.__decisions.push(a);return true}} onApplyHunkChoices={noop} onReviewHunkComment={ok} onReviewHunkCommentEdit={ok} onReviewHunkCommentDelete={noop} aiReviewDecisions={{}} aiReviewComments={{}}/>));
window.__ready=true;`

test('only a file with a known start offers Keep and Revert', async t => {
  const { page, errors } = await mountMotionRegression(t, {
    entry: ENTRY,
    stubsBySpec: { 'lucide-react': CODEVALANCHE_ICON_STUB, 'next/link': `const React=require('react');module.exports={__esModule:true,default:props=>React.createElement('a',props)};` },
    stubsByModule: {
      'lib/localization/codevalancheStudioLocalization': CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      'lib/localization/codevalancheLocalizationRuntime': 'exports.useCodevalancheTextDirection=()=>"ltr";',
      'lib/codevalanche/workspace/diff-stats/classifyDiffStatPath': 'exports.classifyCodevalancheDiffStatPath=()=>"code";',
    },
  }, { viewport: { width: 900, height: 700 }, origin: 'http://127.0.0.1:3427' })
  for (const [name, offered] of [['known.txt', 1], ['older.txt', 0]] as const) {
    const file = page.locator(`[data-changed-file-path="${name}"]`)
    await file.evaluate(element => { (element as HTMLDetailsElement).open = true })
    const hunk = file.getByTestId('studio-review-hunk')
    assert.equal(await hunk.count(), 1, `${name} is shown`)
    assert.equal(await hunk.getByRole('button', { name: 'Keep', exact: true }).count(), offered, `Keep on ${name}`)
    assert.equal(await hunk.getByRole('button', { name: 'Revert', exact: true }).count(), offered, `Revert on ${name}`)
    assert.equal(await file.getByTestId('studio-apply-hunk-choices').count(), offered, `Apply on ${name}`)
    await hunk.focus()
    await page.keyboard.press('r')
    assert.equal(await page.evaluate(() => (window as any).__decisions.length), 1, `R on ${name}`)
  }
  assert.deepEqual(errors, [])
})
