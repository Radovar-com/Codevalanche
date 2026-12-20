import assert from 'node:assert/strict'
import { mounted, focused } from './mounted.mts'
import sheet from './chat.json' with {type:'json'}
const entry=`
import React from 'react';import {createRoot} from 'react-dom/client';
import {EventGroup} from '@/components/ui/event-group';import {EventLine} from '@/components/ui/event-line';
import {FromBox} from '@/components/ui/from-box';import {MessageSquare} from 'lucide-react';
function App(){return <main><EventGroup summary="Three agents reported" icon={<MessageSquare/>} time="21:44">
{['First','Second','Third'].map(s=><EventLine key={s} icon={<MessageSquare/>} time="21:42">{s}</EventLine>)}</EventGroup>
<FromBox from="From the North European settlements reconciliation and reporting project" icon={<MessageSquare/>} showAllLabel="Show all" showLessLabel="Show less">{'Reports arrived from all three projects. '.repeat(24)}</FromBox></main>}
createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;`
mounted(sheet,entry,async page=>{
  const group=page.getByRole('button',{name:/Three agents/})
  await group.waitFor();await page.keyboard.press('Tab');await focused(group)
  await page.keyboard.press('Enter');await page.locator('[data-slot="event-line"]').first().waitFor()
},async page=>{
  const group=page.getByRole('button',{name:/Three agents/})
  await page.keyboard.press('Enter');await focused(group)
  assert.equal(await group.getAttribute('aria-expanded'),'false')
  await page.keyboard.press('Tab')
  const more=page.getByRole('button',{name:'Show all'})
  await focused(more);await page.keyboard.press('Enter')
  await focused(page.getByRole('button',{name:'Show less'}))
  const body=page.locator('[data-slot="from-box-body"]')
  assert.ok(await body.evaluate(el=>el.scrollHeight<=el.clientHeight))
})
