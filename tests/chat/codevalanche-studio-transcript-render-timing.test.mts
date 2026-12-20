import assert from "node:assert/strict"
import test from "node:test"

import {
  CODEVALANCHE_TRANSCRIPT_RENDER_TIMING_GLOBAL_KEY,
  createCodevalancheTranscriptRenderTimingSink,
  finishCodevalancheTranscriptRenderTiming,
  measureCodevalancheTranscriptRender,
  readCodevalancheTranscriptRenderTimingSink,
  recordCodevalancheTranscriptRenderTiming,
  startCodevalancheTranscriptRenderTiming,
  summarizeCodevalancheTranscriptRenderTimings,
} from "../../app/studio/_components/transcript/renderTiming.ts"

function withSink<T>(run: (sink: ReturnType<typeof createCodevalancheTranscriptRenderTimingSink>) => T): T {
  const scope = globalThis as Record<string, unknown>
  const previous = scope[CODEVALANCHE_TRANSCRIPT_RENDER_TIMING_GLOBAL_KEY]
  const sink = createCodevalancheTranscriptRenderTimingSink()
  scope[CODEVALANCHE_TRANSCRIPT_RENDER_TIMING_GLOBAL_KEY] = sink
  try {
    return run(sink)
  } finally {
    if (previous === undefined) delete scope[CODEVALANCHE_TRANSCRIPT_RENDER_TIMING_GLOBAL_KEY]
    else scope[CODEVALANCHE_TRANSCRIPT_RENDER_TIMING_GLOBAL_KEY] = previous
  }
}

test("accounting is completely inert until a sink is installed", () => {
  const scope = globalThis as Record<string, unknown>
  assert.equal(scope[CODEVALANCHE_TRANSCRIPT_RENDER_TIMING_GLOBAL_KEY], undefined)
  assert.equal(readCodevalancheTranscriptRenderTimingSink(), null)
  // The measured branch must still return the computed value, and must not
  // even ask for a clock when nothing is listening.
  assert.equal(startCodevalancheTranscriptRenderTiming(), null)
  assert.equal(measureCodevalancheTranscriptRender("markdownFormat", () => "value"), "value")
  recordCodevalancheTranscriptRenderTiming("highlight", 12)
  finishCodevalancheTranscriptRenderTiming("markdownRender", null)
  assert.equal(scope[CODEVALANCHE_TRANSCRIPT_RENDER_TIMING_GLOBAL_KEY], undefined)
})

test("a disabled sink records nothing, so the harness can pause accounting", () => {
  withSink((sink) => {
    sink.enabled = false
    recordCodevalancheTranscriptRenderTiming("highlight", 4)
    assert.equal(startCodevalancheTranscriptRenderTiming(), null)
    assert.deepEqual(sink.buckets, {})
  })
})

test("each bucket keeps a count, a total and the worst single sample", () => {
  withSink((sink) => {
    recordCodevalancheTranscriptRenderTiming("highlight", 2)
    recordCodevalancheTranscriptRenderTiming("highlight", 8)
    recordCodevalancheTranscriptRenderTiming("markdownFormat", 1.5)
    assert.deepEqual(sink.buckets.highlight, { count: 2, totalMs: 10, maxMs: 8 })
    assert.deepEqual(sink.buckets.markdownFormat, { count: 1, totalMs: 1.5, maxMs: 1.5 })
  })
})

test("a sample that is not a usable duration is refused rather than poisoning the total", () => {
  withSink((sink) => {
    recordCodevalancheTranscriptRenderTiming("diff", Number.NaN)
    recordCodevalancheTranscriptRenderTiming("diff", Number.POSITIVE_INFINITY)
    assert.equal(sink.buckets.diff, undefined)
    // A clock that goes backwards across a render is a measurement fault, not a
    // negative cost: it is clamped, and it is still counted as a sample.
    recordCodevalancheTranscriptRenderTiming("diff", -3)
    assert.deepEqual(sink.buckets.diff, { count: 1, totalMs: 0, maxMs: 0 })
  })
})

test("measuring a synchronous computation returns its value and records one sample", () => {
  withSink((sink) => {
    const value = measureCodevalancheTranscriptRender("markdownFormat", () => "formatted body")
    assert.equal(value, "formatted body")
    assert.equal(sink.buckets.markdownFormat?.count, 1)
    assert.ok((sink.buckets.markdownFormat?.totalMs ?? -1) >= 0)
  })
})

test("a computation that throws still records what it cost before failing", () => {
  withSink((sink) => {
    assert.throws(
      () => measureCodevalancheTranscriptRender("highlight", () => { throw new Error("highlighter refused") }),
      /highlighter refused/,
    )
    assert.equal(sink.buckets.highlight?.count, 1)
  })
})

test("start/finish spans a React subtree commit, and a null start records nothing", () => {
  withSink((sink) => {
    const startedAt = startCodevalancheTranscriptRenderTiming()
    assert.equal(typeof startedAt, "number")
    finishCodevalancheTranscriptRenderTiming("markdownRender", startedAt)
    assert.equal(sink.buckets.markdownRender?.count, 1)
    finishCodevalancheTranscriptRenderTiming("markdownRender", null)
    assert.equal(sink.buckets.markdownRender?.count, 1)
  })
})

test("the summary separates the markdown subtree from the highlighter nested inside it", () => {
  withSink(() => {
    recordCodevalancheTranscriptRenderTiming("transcript", 400)
    recordCodevalancheTranscriptRenderTiming("markdownRender", 300)
    recordCodevalancheTranscriptRenderTiming("highlight", 120)
    recordCodevalancheTranscriptRenderTiming("markdownFormat", 20)
    recordCodevalancheTranscriptRenderTiming("diff", 30)
    const summary = summarizeCodevalancheTranscriptRenderTimings(
      readCodevalancheTranscriptRenderTimingSink()!,
    )
    assert.equal(summary.transcriptMs, 400)
    assert.equal(summary.markdownRenderMs, 300)
    assert.equal(summary.highlightMs, 120)
    // The highlighter runs INSIDE the markdown subtree, so the markdown-only
    // figure is the subtree minus it. Reporting both without saying so would
    // double-count the same milliseconds.
    assert.equal(summary.markdownOnlyMs, 180)
    assert.equal(summary.diffMs, 30)
    assert.equal(summary.markdownFormatMs, 20)
    // Whatever the transcript spent outside the three accounted branches is
    // React's own reconciliation and commit; it is reported, never hidden.
    assert.equal(summary.unaccountedMs, 400 - 300 - 30 - 20)
  })
})

test("a summary never invents negative unaccounted time when the subtrees overlap", () => {
  withSink(() => {
    recordCodevalancheTranscriptRenderTiming("transcript", 10)
    recordCodevalancheTranscriptRenderTiming("markdownRender", 40)
    const summary = summarizeCodevalancheTranscriptRenderTimings(
      readCodevalancheTranscriptRenderTimingSink()!,
    )
    assert.equal(summary.unaccountedMs, 0)
  })
})
