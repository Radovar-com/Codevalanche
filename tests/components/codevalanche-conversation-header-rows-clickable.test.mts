/**
 * 22 Nov 2026, 1.1.72.25: the conversation's "Commit & PR" bar was invisible. It was a child of the 40 px
 * header row, overflowed it, and the message list below painted over it, so the button looked present to
 * isVisible() but every click landed on the list. Rows under the header (banners, the PR bar) sit below it.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

test("a row under the conversation header takes the click, the message list stays below it", async t => {
  const { page, errors } = await mountMotionRegression(t, { entry: `
    import React from 'react'; import {createRoot} from 'react-dom/client';
    import { CodevalancheStudioConversationHeaderView } from '@/app/studio/_components/CodevalancheStudioConversationHeaderView';
    createRoot(document.getElementById('root')).render(<div style={{display:'flex',flexDirection:'column',height:600,width:800}}>
      <CodevalancheStudioConversationHeaderView title="Conversation">
        <div style={{height:45,display:'flex',alignItems:'center'}}><button data-testid="commit-and-pr">Commit &amp; PR</button></div>
      </CodevalancheStudioConversationHeaderView>
      <div className="no-scrollbar flex-1 overflow-auto py-4" style={{background:'white'}} data-testid="messages">Messages</div>
    </div>);window.__ready=true;
  ` })
  const button = page.getByTestId("commit-and-pr")
  await button.waitFor()
  const hit = await button.evaluate(element => {
    const box = element.getBoundingClientRect()
    return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest("[data-testid]")?.getAttribute("data-testid")
  })
  assert.equal(hit, "commit-and-pr", "the button, not the message list, receives the click")
  const [header, messages] = await Promise.all([
    page.locator("[data-conversation-header]").boundingBox(), page.getByTestId("messages").boundingBox()])
  assert.equal(Math.round(header!.height), 40, "the header row itself stays 40 px")
  const row = await button.boundingBox()
  assert.ok(row!.y + row!.height <= messages!.y + 0.5, "the message list starts below the row")
  await button.click({ trial: true })
  assert.deepEqual(errors, [])
})
