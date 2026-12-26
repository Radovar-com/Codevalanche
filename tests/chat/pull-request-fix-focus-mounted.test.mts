import assert from "node:assert/strict"
import test from "node:test"
import type { Page } from "@playwright/test"
import { CODEVALANCHE_STUDIO_ACTIVITY_FIX_PULL_REQUEST_EVENT as activityFix } from "../../app/studio/_components/codevalancheStudioActivityGitModel.ts"
import { browser, Engine, open, editor, show, pass, WORKSPACE, CONVERSATION, RUNS, QUEUE } from "../_helpers/parallelComposerWindow.mts"

const prompt = "Fix the failing checks of pull request 7."
const draft = "My unfinished note"
const other = "conversation-other"

// Hold just the frame scheduled synchronously by the Activity paste. React,
// input events, layout effects and the conversation's draft storage stay live.
async function paste(page: Page, proposalOnly: boolean) {
  const result = await page.evaluate(({ type, detail }) => {
    const request = window.requestAnimationFrame, cancel = window.cancelAnimationFrame
    const frames = new Map<number, FrameRequestCallback>()
    let scheduled = 0
    window.requestAnimationFrame = callback => {
      const id = -(++scheduled)
      frames.set(id, callback)
      return id
    }
    window.cancelAnimationFrame = id => {
      if (!frames.delete(id)) cancel.call(window, id)
    }
    try {
      window.dispatchEvent(new CustomEvent(type, { detail }))
    } finally {
      window.requestAnimationFrame = request
    }
    ;(window as any).__releaseActivityFix = () => {
      window.cancelAnimationFrame = cancel
      const callbacks = [...frames.values()]
      frames.clear()
      for (const callback of callbacks) callback(performance.now())
      return callbacks.length
    }
    return { outcome: (detail as { outcome?: string }).outcome, scheduled }
  }, { type: activityFix, detail: { workspaceId: WORKSPACE, conversationId: CONVERSATION, pullRequestNumber: 7, prompt, proposalOnly } })
  assert.deepEqual(result, { outcome: "accepted", scheduled: 1 })
}

async function rendered(page: Page, id: string, value: string) {
  await page.waitForFunction(({ id, value }) => {
    const panel = (window as any).__panel
    return panel.conversationId === id && panel.agentPrompt === value
      && document.querySelector<HTMLTextAreaElement>("textarea[aria-haspopup=listbox]")?.value === value
  }, { id, value })
}

async function saved(page: Page, engine: Engine, id: string, expected: string) {
  const local = await page.evaluate(id => (window as any).__readDraft(id)?.body ?? "", id)
  const durable = [...engine.drafts].find(([key]) => key.endsWith("/studio-ui-state" + id))?.[1]?.body ?? ""
  assert.deepEqual({ local, durable }, { local: expected, durable: expected })
}

for (const scenario of ["untouched", "typed", "cleared", "proposal cleared", "switched"] as const) {
  test("Activity Fix preserves the mounted editor before focus: " + scenario, { timeout: 60_000 }, async t => {
    const engine = new Engine(), context = await browser!.newContext({ viewport: { width: 1280, height: 900 } })
    t.after(() => context.close())
    await context.route("**/*", route => route.abort())
    const page = await open(t, engine, context)
    const field = editor(page)
    const proposal = scenario === "proposal cleared"
    const pasted = proposal ? prompt : draft + "\n\n" + prompt
    if (!proposal) await field.fill(draft)
    await pass(page, 2)
    await rendered(page, CONVERSATION, proposal ? "" : draft)
    await paste(page, proposal)
    await rendered(page, CONVERSATION, pasted)

    let expected = pasted
    if (scenario === "untouched") {
      await field.evaluate(element => {
        const el = element as HTMLTextAreaElement
        el.setSelectionRange(0, 0)
        el.blur()
      })
    } else if (scenario === "switched") {
      await show(page, engine, other)
      await pass(page, 2)
      await rendered(page, other, "")
      expected = "My other draft"
      await field.fill(expected)
    } else if (scenario === "typed") {
      expected = pasted + " More words"
      await field.press("Control+End")
      await page.keyboard.insertText(" More words")
    } else {
      expected = ""
      await field.clear()
    }
    await rendered(page, scenario === "switched" ? other : CONVERSATION, expected)
    // Observe the synchronous DOM write before a later React commit could hide it.
    const frame = await field.evaluate(element => {
      const el = element as HTMLTextAreaElement
      const fired = (window as any).__releaseActivityFix()
      return { fired, value: el.value, focused: el === document.activeElement, start: el.selectionStart, end: el.selectionEnd }
    })
    assert.equal(frame.fired, scenario === "switched" ? 0 : 1)
    assert.equal(frame.value, expected, "the delayed focus frame must not overwrite the person's edit")
    if (scenario === "untouched") assert.deepEqual([frame.focused, frame.start, frame.end], [true, pasted.length, pasted.length])
    await pass(page, 3)
    await rendered(page, scenario === "switched" ? other : CONVERSATION, expected)
    await saved(page, engine, CONVERSATION, scenario === "switched" ? pasted : expected)
    if (scenario === "switched") {
      await saved(page, engine, other, expected)
      await show(page, engine, CONVERSATION)
      await pass(page, 2)
      await rendered(page, CONVERSATION, pasted)
    }
    assert.equal(engine.requests.filter(r => (r.path === RUNS && r.method === "POST")
      || (r.path === QUEUE && r.body?.kind === "enqueue")).length, 0)
  })
}
