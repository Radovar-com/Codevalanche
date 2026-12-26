import assert from "node:assert/strict"
import test from "node:test"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

test("chat messages reserve a clear turn gap and compact hover bars in either direction", async t => {
  const { page, errors } = await mountMotionRegression(t, {
    stubsBySpec: {
      "mermaid": "exports.__esModule=true;exports.default={initialize(){},render(){throw Error('No diagrams')}};",
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": `${CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB}\ntranslator.has = key => key in COPY;`,
    },
    entry: `
      import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {ChatMessage} from '@/app/studio/_components/CodevalancheStudioChatTimeline';
      import {Banner} from '@/components/ui/banner';
      import {EventLine} from '@/components/ui/event-line';
      const props = { title: 'Demo', workspaceId: 'w', conversationId: 'c', createdAt: '2026-11-17T08:40:00Z',
        changedPaths: [], changedFiles: [], changedFileDiffs: [], changedFilesCollapsed: false, copied: false,
        onCopy: id => window.__actions.push(['copy', id]), onBranch: id => window.__actions.push(['fork', id]) };
      window.__actions = [];
      createRoot(document.getElementById('root')).render(<main className="cv-chat-flow" style={{padding:16}}>
        <ChatMessage {...props} id="prompt" role="user" body="Please check my project."/>
        <ChatMessage {...props} id="first-answer" role="assistant" body="The build passed."/>
        <ChatMessage {...props} id="second-answer" role="assistant" body="The smoke tests passed too." copied/>
        <ChatMessage {...props} id="next-prompt" role="user" body="Thanks."/>
        <EventLine data-chat-row="line" data-testid="first-event" icon={<span>·</span>}>The assistant finished</EventLine>
        <EventLine data-chat-row="line" data-testid="second-event" icon={<span>·</span>}>The Coordinator verified the result</EventLine>
        <Banner tone="warning" data-testid="merge-alert">A file needs review</Banner>
      </main>);
      window.__ready = true;
    `,
  }, { viewport: { width: 340, height: 600 }, theme: "light" })
  const transcript = page.locator("main")
  const prompt = transcript.getByTestId("studio-chat-message-user").first()
  const firstAnswer = transcript.getByTestId("studio-chat-message-assistant").first()
  const footer = prompt.getByTestId("studio-chat-message-actions")
  await footer.waitFor()

  const measure = () => transcript.evaluate(element => {
    return [...element.querySelectorAll("article")].map((message, index, all) => {
      const footer = message.querySelector('[data-testid="studio-chat-message-actions"]')!
      const next = all[index + 1]
      const body = message.querySelector('.cv-user-bubble, [data-testid="playlist-assistant-response"]')!
      const nextBody = next?.querySelector('.cv-user-bubble, [data-testid="playlist-assistant-response"]')
      const timestamp = footer.querySelector("[title]:not(button)")!
      const buttons = [...footer.querySelectorAll("button")]
      const rect = (node: Element) => node.getBoundingClientRect()
      return {
        clearGap: next ? rect(next).top - rect(footer).bottom : null,
        bodyGap: nextBody ? rect(nextBody).top - rect(body).bottom : null,
        timeFont: getComputedStyle(timestamp).fontSize,
        buttonSize: buttons.map(button => [rect(button).width, rect(button).height]),
        iconSize: buttons.map(button => [rect(button.querySelector("svg")!).width, rect(button.querySelector("svg")!).height]),
        order: [...footer.children].map(item => item.matches("button") ? "action" : "time"),
        leftToRight: [...footer.children].map(rect).every((box, i, items) => i === 0 || box.left > items[i - 1]!.left),
        rightToLeft: [...footer.children].map(rect).every((box, i, items) => i === 0 || box.left < items[i - 1]!.left),
      }
    })
  })
  const idle = await measure()
  // §5b.2 (5 Dec 2026): the toolbar reserves no band; it sits in the gap under its message, with clear air below it (22 Dec 2026).
  assert.deepEqual(idle.map(row => [row.clearGap, row.bodyGap]), [[12, 36], [12, 36], [12, 36], [null, null]])
  await transcript.getByTestId("merge-alert").evaluate(node => Promise.all(node.getAnimations().map(animation => animation.finished)))
  const measureEventGaps = () => transcript.evaluate(element => {
    const nodes = [...element.children].slice(-4)
    return nodes.slice(1).map((node, index) => node.getBoundingClientRect().top - nodes[index]!.getBoundingClientRect().bottom)
  })
  assert.deepEqual(await measureEventGaps(), [36, 8, 12], "events stand one message gap under a message (its toolbar shows there) and the alert has its own block spacing")
  for (const row of idle) {
    assert.equal(row.timeFont, "11px")
    assert.ok(row.buttonSize.every(size => size[0] === 24 && size[1] === 24))
    assert.ok(row.iconSize.every(size => size[0] === 12 && size[1] === 12))
    assert.equal(row.leftToRight, true)
  }
  assert.deepEqual(idle.map(row => row.order), [["time", "action"], ["action", "action", "time"], ["action", "action", "time"], ["time", "action"]])

  await prompt.hover()
  await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-testid="studio-chat-message-actions"]')!).opacity === "1")
  assert.deepEqual((await measure()).map(row => row.bodyGap), idle.map(row => row.bodyGap), "revealing the toolbar does not move the next message")
  await prompt.getByRole("button", { name: "Copy message" }).click()
  const fork = firstAnswer.getByRole("button", { name: "Fork from this message" })
  await fork.press("Enter")
  assert.deepEqual(await page.evaluate(() => (window as any).__actions), [["copy", "prompt"], ["fork", "first-answer"]])

  await page.evaluate(() => { document.documentElement.dir = "rtl" })
  assert.ok((await measure()).every(row => row.rightToLeft))
  await transcript.evaluate(element => element.setAttribute("data-chat-context", "coordinator"))
  assert.deepEqual(await measureEventGaps(), [36, 8, 16], "coordinator activity has more space at the boundary with a message or card")
  assert.deepEqual((await measure()).map(row => row.clearGap), [12, 12, 12, null])
  assert.deepEqual(errors, [])
})
