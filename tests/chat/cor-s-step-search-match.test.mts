// COR-S (5 Dec 2026): where the searched words are marked in a step's output,
// and where Escape takes the reader back.
import assert from "node:assert/strict"
import test from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
registerRepositoryImportResolution()
const reveal = await import("../../app/studio/_components/transcript/codevalancheStepSearchReveal.ts")

test("COR-S: the match is found ignoring case and accents, as a range of the printed text", () => {
  const text = "line one\nRésultat: Quartz-Output-4417 ok"
  const match = reveal.findCodevalancheStepSearchMatch(text, "  quartz-output-4417 ")!
  assert.equal(text.slice(match.start, match.end), "Quartz-Output-4417")
  const accent = reveal.findCodevalancheStepSearchMatch(text, "resultat")!
  assert.equal(text.slice(accent.start, accent.end), "Résultat")
  const emoji = "😀 Ș ok ȘTIINȚĂ"
  const wide = reveal.findCodevalancheStepSearchMatch(emoji, "stiinta")!
  assert.equal(emoji.slice(wide.start, wide.end), "ȘTIINȚĂ")
  // The longest word is the one marked.
  const both = reveal.findCodevalancheStepSearchMatch(text, "ok quartz-output")!
  assert.equal(text.slice(both.start, both.end), "Quartz-Output")
  assert.equal(reveal.findCodevalancheStepSearchMatch(text, "absent"), null)
})

test("COR-S: a held fold is released by a click; leaving drops the target and returns the reading place", () => {
  reveal.beginCodevalancheStepSearchReveal({ workspaceId: "w", conversationId: "c", runId: "r", stepId: "s", query: "q", returnTo: null })
  const target = reveal.readCodevalancheStepSearchTarget()
  assert.equal(reveal.isCodevalancheStepSearchHeldOpen(target, "s"), true)
  reveal.releaseCodevalancheStepSearchFold("s")
  assert.equal(reveal.isCodevalancheStepSearchHeldOpen(reveal.readCodevalancheStepSearchTarget(), "s"), false)
  assert.equal(reveal.isCodevalancheStepSearchHeldOpen(reveal.readCodevalancheStepSearchTarget(), "group"), true)

  const pushed: string[] = []
  const win = (href: string) => ({
    location: { href },
    history: { pushState: (_: unknown, __: string, url: string) => pushed.push(url) },
    requestAnimationFrame: (run: () => void) => { run(); return 0 },
  }) as never
  const scrolled: number[] = []
  // The place is set again each frame until it holds; it holds after the first.
  const scroller = {
    isConnected: true, scrollTop: 0, scrollHeight: 2000, clientHeight: 400,
    querySelector: () => null, querySelectorAll: () => [],
    scrollTo({ top }: { top: number }) { scrolled.push(top); this.scrollTop = top },
  } as never
  // Same conversation: back to the offset.
  reveal.beginCodevalancheStepSearchReveal({ workspaceId: "w", conversationId: "c", runId: "r", stepId: "s", query: "q",
    returnTo: { workspaceId: "w", conversationId: "c", href: "http://x/studio?workspaceId=w&conversationId=c", scrollTop: 250 } })
  reveal.returnFromCodevalancheStepSearch(scroller, win("http://x/studio?workspaceId=w&conversationId=c"))
  assert.deepEqual(scrolled, [250])
  assert.equal(reveal.readCodevalancheStepSearchTarget(), null)
  // Another conversation: reopened at its address (its own reading place is restored there).
  reveal.beginCodevalancheStepSearchReveal({ workspaceId: "w", conversationId: "c2", runId: "r", stepId: "s", query: "q",
    returnTo: { workspaceId: "w", conversationId: "c", href: "http://x/studio?workspaceId=w&conversationId=c", scrollTop: 250 } })
  reveal.returnFromCodevalancheStepSearch(scroller, win("http://x/studio?workspaceId=w&conversationId=c2"))
  assert.deepEqual(pushed, ["http://x/studio?workspaceId=w&conversationId=c"])
  assert.deepEqual(scrolled, [250])
})
