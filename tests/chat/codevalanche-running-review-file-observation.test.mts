import assert from "node:assert/strict"
import { mkdtemp, readdir, rm, rmdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import type { Page } from "@playwright/test"

import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const activeRun = { workspaceId: "alpha", pendingPromptId: "prompt-a", baselineSnapshotId: "before/a", isRunningAgent: true }

async function mount(t: test.TestContext, native = true) {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React, { useState } from "react";
      import { createRoot } from "react-dom/client";
      import { flushSync } from "react-dom";
      import { useAgentChatRunningReview } from "@/app/studio/_components/containers/useAgentChatRunningReview";

      if (${native}) document.documentElement.setAttribute("data-codevalanche-node-on-demand", "1");
      let epoch = 0;
      let stream;
      window.EventSource = class {
        constructor(path) {
          if (path !== "/__codevalanche/state-notifications/v1") throw new Error(path);
          const ownEpoch = String(++epoch);
          let sequence = 0;
          this.frame = (type, sources = []) => {
            this.onmessage?.({ data: JSON.stringify({ type, sources, epoch: ownEpoch, sequence: ++sequence }) });
          };
          this.heartbeat = setInterval(() => { if (sequence) this.frame("heartbeat"); }, 200);
          stream = this;
        }
        close() { clearInterval(this.heartbeat); }
      };
      window.__announce = (type, sources) => stream?.frame(type, sources);
      window.__disconnect = () => stream?.onerror?.(new Event("error"));
      window.__visibility = (state) => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
        document.dispatchEvent(new Event("visibilitychange"));
      };
      window.__requests = [];
      window.__useFiles = files => { window.__files = files };
      window.__refuseNext = () => { window.__refuseRead = true };
      window.fetch = (path, options) => new Promise(resolve => {
        const url = new URL(path, location.href);
        const request = {
          path: url.pathname, snapshot: url.searchParams.get("snapshotId"), view: url.searchParams.get("view"), signal: options.signal,
          at: performance.now(), bodyRead: false,
          answer(files) {
            const payload = ${native}
              ? { ok: true, runningReview: { fileCount: files.length, addedLineCount: files.length, deletedLineCount: 0, firstChangedPath: files[0] ?? null } }
              : { ok: true, compare: { workspaceId: "alpha", createdAt: "2026-01-01T00:00:00.000Z",
                base: { type: "snapshot", snapshotId: "before/a", label: "Before" }, target: { type: "current", snapshotId: null, label: "Current" },
                summary: { addedFileCount: 0, removedFileCount: 0, modifiedFileCount: files.length, unchangedFileCount: 0, changedFileCount: files.length },
                files: files.map(path => ({ path, status: "modified", beforeLineCount: 1, afterLineCount: 1, lineDelta: 0, previewLines: [] })) } };
            const response = Response.json(payload);
            const read = response.text.bind(response);
            response.text = async () => {
              const content = await read();
              request.bodyRead = true;
              return content;
            };
            resolve(response);
          },
        };
        window.__requests.push(request);
        if (window.__refuseRead) {
          window.__refuseRead = false;
          resolve(new Response(null, { status: 503 }));
        } else if (window.__files) request.answer(window.__files);
      });
      function App() {
        const [input, setInput] = useState({ ...${JSON.stringify(activeRun)}, isRunningAgent: false, baselineSnapshotId: null });
        window.__setRun = input => flushSync(() => setInput(input));
        const review = useAgentChatRunningReview({
          ...input, latestReviewCompare: null, selectedPath: null, setError() {}, refresh() {},
          onOpenCodeReview: path => { window.__openedPath = path; },
        });
        window.__openReview = review.handleOpenRunningReviewChanges;
        const result = review.runningReviewCompare;
        const label = result && "firstChangedPath" in result
          ? result.firstChangedPath + (result.fileCount > 1 ? " (" + result.fileCount + ")" : "")
          : result?.files.map(file => file.path).join(",") ?? "empty";
        return <output data-testid="running-review">{label}</output>;
      }
      flushSync(() => createRoot(document.getElementById("root")).render(<App />));
      window.__ready = true;
    `,
  })
  return openCodevalancheChromiumBundle(t, script, { fakeClock: true })
}

const readCount = (page: Page) => page.evaluate(() => (window as any).__requests.length)
const waitForRead = (page: Page, count: number) => page.waitForFunction(
  (expected) => (window as any).__requests.length >= expected, count, { timeout: 1_500 })
const expectReview = (page: Page, text: string) => page.getByTestId("running-review").getByText(text, { exact: true }).waitFor({ timeout: 1_500 })
const answer = (page: Page, index: number, ...files: string[]) => page.evaluate(
  ({ requestIndex, paths }) => (window as any).__requests[requestIndex].answer(paths), { requestIndex: index, paths: files })
const setRun = (page: Page, input = activeRun) => page.evaluate((next) => (window as any).__setRun(next), input)
const announce = (page: Page, type: string, ...sources: string[]) => page.evaluate(
  ({ frame, names }) => (window as any).__announce(frame, names), { frame: type, names: sources })

test("files updates the running diff before the old tick and quiet fallback finds an ignored write", async (t) => {
  const { page, errors } = await mount(t)
  await page.clock.runFor(5_100)
  assert.equal(await readCount(page), 0, "no read without an active comparison")
  await setRun(page)
  await waitForRead(page, 1)
  const first = await page.evaluate(() => {
    const request = (window as any).__requests[0]
    return { path: request.path, snapshot: request.snapshot, view: request.view }
  })
  assert.deepEqual(first, { path: "/api/codevalanche/workspaces/alpha/compare", snapshot: "before/a", view: "running-review" })
  await answer(page, 0, "first.ts")
  await expectReview(page, "first.ts")

  await announce(page, "ready")
  await page.clock.runFor(1_100)
  await waitForRead(page, 2)
  await answer(page, 1, "catch-up.ts")
  await expectReview(page, "catch-up.ts")
  await page.clock.runFor(1_100)
  await announce(page, "change", "files")
  await waitForRead(page, 3)
  await answer(page, 2, "noticed.ts")
  await expectReview(page, "noticed.ts")
  const elapsed = await page.evaluate(() => (window as any).__requests[2].at - (window as any).__requests[0].at)
  assert.ok(elapsed < 5_000, "the file announcement refreshed inside the old cadence")

  await page.clock.runFor(29_500)
  assert.equal(await readCount(page), 3, "the event replaced the pending tick")
  await page.clock.runFor(600)
  await waitForRead(page, 4)
  await answer(page, 3, "noticed.ts", "Cargo.lock", "dist/report.md")
  await expectReview(page, "noticed.ts (3)")
  assert.equal(await page.evaluate(() => {
    (window as any).__openReview()
    return (window as any).__openedPath
  }), "noticed.ts", "the summary opens the first changed file")

  await page.evaluate(() => (window as any).__visibility("hidden"))
  await announce(page, "change", "files")
  await page.clock.runFor(11_000)
  assert.equal(await readCount(page), 4, "no hidden comparison even on a file signal")
  await page.evaluate(() => (window as any).__visibility("visible"))
  await waitForRead(page, 5)
  await answer(page, 4, "visible.ts")
  await expectReview(page, "visible.ts")
  assert.deepEqual(errors, [])
})

test("healthy Review reads twice per minute at rest and catches local edits and reconnection", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "neon-running-review-"))
  const files = ["z-before.ts", "a-notified.ts", "Cargo.lock", "0-recovered.ts"]
  t.after(async () => {
    for (const file of files) await rm(path.join(directory, file), { force: true })
    await rmdir(directory)
  })
  const { page, errors } = await mount(t)
  // Only the explicit clock steps should count toward the read deadlines.
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10_000))
  async function writeFixtureFile(file: string) {
    await writeFile(path.join(directory, file), "synthetic edit\n")
    await page.evaluate((names) => (window as any).__useFiles(names), (await readdir(directory)).sort())
  }

  await writeFixtureFile("z-before.ts")
  await setRun(page)
  await expectReview(page, "z-before.ts")
  await announce(page, "ready")
  await page.clock.runFor(1_100)
  await waitForRead(page, 2)

  const beforeIdle = await readCount(page)
  for (let tick = 0; tick < 12; tick++) await page.clock.runFor(5_100)
  const idleReads = (await readCount(page)) - beforeIdle
  t.diagnostic(`${idleReads} review reads in 61.2 seconds with a healthy, quiet feed`)
  assert.equal(idleReads, 2)

  const beforeSignal = await readCount(page)
  await writeFixtureFile("a-notified.ts")
  await announce(page, "change", "files")
  await page.clock.runFor(1_100)
  await expectReview(page, "a-notified.ts (2)")
  assert.equal(await readCount(page), beforeSignal + 1)

  await writeFixtureFile("Cargo.lock")
  await page.clock.runFor(28_000)
  assert.equal(await readCount(page), beforeSignal + 1, "there is no follow-up read on the old cadence")
  await page.clock.runFor(2_100)
  await expectReview(page, "Cargo.lock (3)")
  assert.equal(await readCount(page), beforeSignal + 2, "one safety read recovers the unannounced file")

  const beforeReconnect = await readCount(page)
  await page.evaluate(() => (window as any).__disconnect())
  await writeFixtureFile("0-recovered.ts")
  await page.clock.runFor(300)
  await announce(page, "ready")
  await page.clock.runFor(1_100)
  await expectReview(page, "0-recovered.ts (4)")
  assert.equal(await readCount(page), beforeReconnect + 1)

  await page.evaluate(() => (window as any).__refuseNext())
  await announce(page, "change", "files")
  await page.clock.runFor(1_100)
  assert.equal(await readCount(page), beforeReconnect + 2)
  await page.clock.runFor(5_100)
  assert.equal(await readCount(page), beforeReconnect + 3, "a refused read keeps the five-second retry")
  await expectReview(page, "0-recovered.ts (4)")
  assert.deepEqual(errors, [])
})

test("running review coalesces changes and retires the old workspace response", async (t) => {
  const { page, errors } = await mount(t)
  await setRun(page)
  await waitForRead(page, 1)
  await answer(page, 0, "alpha.ts")
  await expectReview(page, "alpha.ts")
  await announce(page, "ready")
  await page.clock.runFor(1_100)
  await waitForRead(page, 2)
  await announce(page, "change", "files")
  await announce(page, "change", "files")
  await announce(page, "change", "files")
  assert.equal(await readCount(page), 2, "one read stays in flight")
  await answer(page, 1, "alpha-updated.ts")
  await expectReview(page, "alpha-updated.ts")
  await page.clock.runFor(1_100)
  await waitForRead(page, 3)
  const gap = await page.evaluate(() => (window as any).__requests[2].at - (window as any).__requests[1].at)
  assert.ok(gap >= 1_000, "a burst never starts consecutive comparisons less than a second apart")
  await answer(page, 2, "alpha-after-burst.ts")
  await expectReview(page, "alpha-after-burst.ts")
  await page.clock.runFor(1_100)
  assert.equal(await readCount(page), 3, "the burst queued exactly one follow-up")

  await announce(page, "change", "files")
  await waitForRead(page, 4)
  await setRun(page, { ...activeRun, workspaceId: "beta", baselineSnapshotId: "before/b" })
  await expectReview(page, "empty")
  await waitForRead(page, 5)
  assert.equal(await page.evaluate(() => (window as any).__requests[3].signal.aborted), true)
  await answer(page, 4, "beta.ts")
  await expectReview(page, "beta.ts")
  await answer(page, 3, "late-alpha.ts")
  await page.waitForFunction(() => (window as any).__requests[3].bodyRead)
  assert.equal(await page.getByTestId("running-review").textContent(), "beta.ts")
  assert.deepEqual(errors, [])
})

test("an older shell still reads the running comparison every quiet window", async (t) => {
  const { page, errors } = await mount(t, false)
  await setRun(page)
  await waitForRead(page, 1)
  await answer(page, 0, "first.ts")
  await expectReview(page, "first.ts")
  await page.clock.runFor(5_100)
  await waitForRead(page, 2)
  await answer(page, 1, "first.ts", "dist/report.md")
  await expectReview(page, "first.ts,dist/report.md")
  assert.deepEqual(errors, [])
})

test("the plan and the file list use complete counts even when the changed fragment is capped", async () => {
  const { buildCodevalancheStudioRunPlanHud } = await import("../../app/studio/_components/codevalancheStudioRunPlanHudModel.ts")
  const { getChangedFileCounts } = await import("../../app/studio/_components/changedFilesCardModel.ts")
  const previewLines = Array.from({ length: 117 }, () => ({ type: "remove" as const, value: "old" }))
  const file = {
    status: "modified" as const, path: "work.ts", beforeLineCount: 400, afterLineCount: 400, lineDelta: 0,
    addedLineCount: 200, deletedLineCount: 200, previewLines,
    hunks: [{ lines: previewLines, id: "h", truncated: true, header: "@@", oldStart: 1, newStart: 1, oldCount: 400, newCount: 400 }],
  }
  const input = {
    isRunningAgent: false, plan: { planId: "p", steps: [{ id: "one", title: "Work" }], summary: "Plan" },
    latestReviewCompare: { summary: { changedFileCount: 1 }, files: [file] },
    runningReviewCompare: { fileCount: 1, addedLineCount: 200, deletedLineCount: 200, firstChangedPath: "work.ts" },
    latestRun: { id: "p", status: "completed" },
  } as Parameters<typeof buildCodevalancheStudioRunPlanHud>[0]
  for (const isRunningAgent of [true, false]) {
    const view = buildCodevalancheStudioRunPlanHud({ ...input, isRunningAgent })
    assert.deepEqual([view.addedLineCount, view.deletedLineCount], [200, 200])
  }
  assert.deepEqual(getChangedFileCounts(null, file), { added: 200, deleted: 200 })
  const { addedLineCount: _a, deletedLineCount: _d, ...legacy } = file
  assert.deepEqual(getChangedFileCounts(null, legacy), { added: 0, deleted: 117, partial: true })
})

test("a skipped comparison stays visible in the plan even without comparable changes", async () => {
  const { buildCodevalancheStudioRunPlanHud } = await import("../../app/studio/_components/codevalancheStudioRunPlanHudModel.ts")
  const input = {
    isRunningAgent: false, plan: { planId: "p", steps: [{ id: "one", title: "Work" }], summary: "Plan" },
    latestReviewCompare: { summary: { changedFileCount: 0 }, files: [], skippedFileCount: 1 },
    runningReviewCompare: { fileCount: 0, addedLineCount: 0, deletedLineCount: 0, firstChangedPath: null, skippedFileCount: 1 },
    latestRun: { id: "p", status: "completed" },
  } as Parameters<typeof buildCodevalancheStudioRunPlanHud>[0]
  for (const isRunningAgent of [true, false]) {
    const view = buildCodevalancheStudioRunPlanHud({ ...input, isRunningAgent })
    assert.match(view.fileSummary ?? "", /unavailable or partial line counts.*1/iu)
    assert.equal(view.deletedLineCount, 0)
  }
})
