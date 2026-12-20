import assert from 'node:assert/strict'
import { mounted, focused } from './mounted.mts'
import sheet from './decision.json' with {type:'json'}
const entry = `
import React from 'react'; import {createRoot} from 'react-dom/client';
import {CodevalancheStudioDecisionsPopover as Panel} from '@/app/studio/_components/CodevalancheStudioDecisionsPopover';
import {CodevalancheStudioDecisionCard as Card} from '@/app/studio/_components/CodevalancheStudioDecisionCard';
function App(){const [anchor,register]=React.useState(null);const [open,setOpen]=React.useState(false);
return <><div ref={register}/>{anchor && <Panel anchor={anchor} count={3} open={open} onOpenChange={setOpen}>
{[1,2,3].map(i=><Card key={i} title="Project North European settlements reconciliation with the Coordinator" icon="?" />)}</Panel>}</>}
createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;`
mounted(sheet,entry,async page=>{
  await page.getByTestId('coordinator-decisions-toggle').waitFor()
  await page.keyboard.press('Tab'); await page.keyboard.press('Enter')
  await page.getByRole('dialog').waitFor()
  await page.waitForFunction(()=>document.activeElement?.tagName === 'H2', undefined, {timeout:2000})
},async page=>{
  const toggle=page.getByTestId('coordinator-decisions-toggle')
  for(const key of ['Escape','Enter']){
    await page.keyboard.press('Tab')
    await focused(page.getByRole('dialog').getByRole('button',{name:'Close'}))
    await page.keyboard.press(key)
    await page.getByRole('dialog').waitFor({state:'hidden'})
    await focused(toggle)
    if(key==='Escape'){await page.keyboard.press('Enter');await page.waitForFunction(()=>document.activeElement?.tagName==='H2')}
  }
  assert.equal(await toggle.getAttribute('aria-pressed'),'false')
})
