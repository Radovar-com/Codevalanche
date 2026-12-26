import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

/**
 * How long project B waits while project A is busy making its agents' own copies (22 Dec 2026).
 * Two times, both in B:
 *  - an owner action that needs B's lock and changes nothing (`reopen_mission` on an open project);
 *  - a finished agent of B reopened by the owner: from the click to its run at work.
 * Everything goes through the app's own route, from its page. Only for two probe projects.
 */

/** The value below which `share` of the sorted values lie; null with none. */
export function percentile(values, share) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * share) - 1)]
}

/** An agent of A that still waits for its own copy. */
export function copyInProgress(view) {
  return (view?.tasks ?? []).some(task => task.activeAssignment && !task.nativeWorking && !task.worktreePath)
}

/**
 * `call(workspaceId, body | null)`: an action, or the overview with null. `now` and `sleep` come from the caller.
 * An action counts when A was busy as it began, so times taken after A was done never flatter the result.
 */
export async function measureTwoProjects({ call, now, sleep, slow, other, agentId, waitForSlowMs = 300_000, limitMs = 600_000, everyMs = 250 }) {
  if (slow === other) throw new Error("the two projects must differ")
  const from = now()
  while (!copyInProgress(await call(slow, null))) {
    if (now() - from > waitForSlowMs) throw new Error("project A never made a copy: nothing was measured")
    await sleep(everyMs)
  }
  const task = (await call(other, null)).tasks?.find(row => row.assignmentId === agentId)
  if (!task) throw new Error("project B has no such agent")
  if (task.activeAssignment && task.nativeWorking) throw new Error("the agent of project B is already working")
  const began = now()
  let slowUntil = null
  let startedAfterMs = null
  const actions = []
  let busy = true
  const reopened = call(other, { action: "task", taskAction: "reopen", assignmentId: agentId, expectedTaskRevision: task.assignmentRevision, note: "Reply with the word ready. Change nothing." })
    .then(() => now() - began)
  // Its failure is read at the end; it must not end the process before.
  reopened.catch(() => {})
  while (now() - began < limitMs) {
    const at = now()
    await call(other, { action: "reopen_mission" })
    if (busy) actions.push(now() - at)
    busy = copyInProgress(await call(slow, null))
    if (!busy) slowUntil ??= now() - began
    if (startedAfterMs === null) {
      const row = (await call(other, null)).tasks?.find(row => row.assignmentId === agentId)
      if (row?.nativeWorking) startedAfterMs = now() - began
    }
    if (!busy && startedAfterMs !== null) break
    await sleep(everyMs)
  }
  return {
    slowForMs: slowUntil, reopenAnsweredMs: await reopened, startedAfterMs,
    startedWhileBusy: startedAfterMs !== null && (slowUntil === null || startedAfterMs < slowUntil),
    actionsWhileBusy: actions.length, actionMedianMs: percentile(actions, 0.5), actionP95Ms: percentile(actions, 0.95), actionMaxMs: percentile(actions, 1),
  }
}

async function main(args) {
  const value = name => { const at = args.indexOf(`--${name}`); return at < 0 ? null : args[at + 1] }
  const [cdpUrl, slow, other, agentId, out, version] = ["cdp-url", "slow", "other", "agent", "out", "version"].map(value)
  if (![cdpUrl, slow, other, agentId, out, version].every(Boolean)) {
    throw new Error("usage: two-projects.mjs --cdp-url <url> --slow <workspace A> --other <workspace B> --agent <finished agent of B> --version <installed version> --out <folder>")
  }
  const { chromium } = await import("@playwright/test")
  const browser = await chromium.connectOverCDP(cdpUrl)
  try {
    const page = browser.contexts()[0]?.pages()[0]
    if (!page) throw new Error(`no page at ${cdpUrl}`)
    const call = (workspace, body) => page.evaluate(async ({ workspace, body }) => {
      const route = `/api/codevalanche/workspaces/${encodeURIComponent(workspace)}/projects`
      const response = body
        ? await fetch(route, { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
        : await fetch(`${route}?view=overview`, { cache: "no-store", credentials: "same-origin" })
      const answer = await response.json()
      if (!response.ok || answer.ok !== true) throw new Error(`${body?.action ?? "overview"}: ${response.status} ${JSON.stringify(answer).slice(0, 300)}`)
      return body ? true : answer.view
    }, { workspace, body })
    const result = await measureTwoProjects({ call, now: () => performance.now(), sleep: ms => new Promise(done => setTimeout(done, ms)), slow, other, agentId })
    mkdirSync(out, { recursive: true })
    const file = path.join(out, `two-projects-${version}-${Date.now()}.json`)
    writeFileSync(file, JSON.stringify({ version, at: new Date().toISOString(), ...result }, null, 2))
    console.log(JSON.stringify(result, null, 2))
    console.log(file)
  } finally {
    await browser.close()
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exit(1) })
}
