// 1.1.80.2 regression (probe t02-inainte-primul-caracter, 7 Dec 2026): a message sent in the
// first moments of a run, before the run's exact model binding is known, stood on screen as
// "Checking..." for ever and never reached the agent. The steer outbox had no binding, so it
// sent nothing, yet answered "indeterminate" (maybe delivered), which keeps the words on their
// row and never queues them. Nothing left the tab, so the answer must be a definite "refused":
// the words then go to the queue and run as the next turn, as on 1.1.79.2.
import assert from "node:assert/strict"
import path from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"
import * as esbuild from "esbuild"
import { createElement } from "react"
import { renderToString } from "react-dom/server"

async function loadHook() {
  const root = process.cwd()
  const out = path.join(root, "node_modules", ".cache", "codevalanche-tests", `steer-outbox-${process.pid}-${Date.now()}.mjs`)
  await esbuild.build({
    entryPoints: [path.join(root, "app/studio/_components/containers/useAgentChatSteerOutbox.ts")],
    bundle: true, platform: "node", format: "esm", outfile: out, logLevel: "silent",
    external: ["react", "react-dom", "zod"], tsconfig: path.join(root, "tsconfig.json"),
  })
  return (await import(pathToFileURL(out).href)) as typeof import("../../app/studio/_components/containers/useAgentChatSteerOutbox.ts")
}

const attempt = { runId: "run_1", messageId: "msg_1", message: "INAINTE-1: in your reply also include the word KAPPA." }

test("a steer with no live run binding is refused, so the words are queued instead of hanging on Checking...", async () => {
  const { useAgentChatSteerOutbox } = await loadHook()
  let outbox: ReturnType<typeof useAgentChatSteerOutbox> | undefined
  const scope = {}
  renderToString(createElement(() => { outbox = useAgentChatSteerOutbox(scope, null); return null }))
  assert.ok(outbox)
  assert.equal(await outbox.submit(attempt as never), "refused")
})
