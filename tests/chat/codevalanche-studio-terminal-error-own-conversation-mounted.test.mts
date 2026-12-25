/**
 * The Terminal's red line belongs to the conversation whose shell failed. The
 * real terminal hook in Chromium; the desktop bridge refuses a plan the way
 * the host does (`{ ok: false, error }`).
 */
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { A05_PTY_STUBS, ptyEntry } from "../_helpers/upfA05PtyEntry.mts"

const conversation = (conversationId: string | null, ...listed: string[]) => ({ workspaceId: "w1", conversationId, conversations: listed.map((id) => ({ id })) })

async function mount(t: TestContext, first: ReturnType<typeof conversation>) {
  const bundle = await buildCodevalancheChromiumBundle({
    stubsByModule: A05_PTY_STUBS,
    entry: `${ptyEntry({ ids: [], conversation: first as { workspaceId: string; conversationId: string | null; conversations: { id: string }[] } })}
      const pty = globalThis.codevalancheDesktop.pty; const plan = pty.plan;
      pty.plan = (request) => window.__refuse ? new Promise(resolve => { window.__refusePlan = () => resolve({ ok: false, error: "codevalanche_pty_workspace_not_admitted" }) }) : plan(request);
      window.__ready = true;
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, bundle, {})
  const w = <T,>(run: () => T) => page.evaluate(run)
  const key = () => w(() => (window as any).__pty.read().error?.key ?? null)
  await page.waitForFunction(() => (window as any).__pty.read().adoption === "available")
  const refuse = async () => {
    await w(() => { (window as any).__refuse = true; void (window as any).__pty.c.openSession() })
    await page.waitForFunction(() => (window as any).__refusePlan)
  }
  const answer = () => w(async () => { (window as any).__refusePlan(); for (let frame = 0; frame < 3; frame += 1) await new Promise((resolve) => requestAnimationFrame(resolve)) })
  const select = (next: ReturnType<typeof conversation>) => page.evaluate((next) => (window as any).__pty.setConversation(next), next)
  return { page, errors, key, refuse, answer, select }
}

test("a shell that could not start in one conversation is not reported over another one's terminal", async (t) => {
  const { errors, key, refuse, answer, select } = await mount(t, conversation("a", "a", "b"))
  await refuse()
  await answer()
  const failed = await key()
  assert.ok(failed, "the conversation whose shell failed says so")
  await select(conversation("b", "a", "b"))
  assert.equal(await key(), null, "nothing failed in this conversation")
  await select(conversation("a", "a", "b"))
  assert.equal(await key(), failed, "the failure is still told where it happened")
  assert.deepEqual(errors, [])
})

test("a refusal that arrives after the conversation was left stays with that conversation", async (t) => {
  const { errors, key, refuse, answer, select } = await mount(t, conversation("a", "a", "b"))
  await refuse()
  await select(conversation("b", "a", "b"))
  await answer()
  assert.equal(await key(), null)
  await select(conversation("a", "a", "b"))
  assert.ok(await key())
  assert.deepEqual(errors, [])
})
