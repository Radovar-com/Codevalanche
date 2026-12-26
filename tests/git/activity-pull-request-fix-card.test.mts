import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { createHookHost, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"
import { CODEVALANCHE_STUDIO_ACTIVITY_FIX_PULL_REQUEST_EVENT } from "../../app/studio/_components/codevalancheStudioActivityGitModel.ts"

function mount(t: TestContext) {
  const events = new EventTarget()
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", { value: events, configurable: true })
  let host = createHookHost()
  t.after(() => {
    host.dispose()
    if (descriptor) Object.defineProperty(globalThis, "window", descriptor)
    else Reflect.deleteProperty(globalThis, "window")
  })
  const repository = { owner: "org", repository: "repo", remote: "origin" }
  const pullRequest = { number: 9, title: "Report", headBranch: "topic", baseBranch: "main", conflictState: "conflicting", comments: [], checks: [] }
  const input = { visible: true, conversationId: "chat", workspaceId: "ws" }
  const { CodevalancheStudioActivityPullRequestSection } = loadWholeModule("app/studio/_components/CodevalancheStudioActivityGitSection.tsx", {
    react: { useState: (initial: unknown) => host.react.useState(initial) },
    "@/lib/localization/codevalancheStudioLocalization.ts": { translateCodevalancheStudio: (key: string) => key },
    "./codevalancheStudioActivitySnapshot.tsx": { useOptionalCodevalancheStudioActivitySnapshot: () => null },
    "./useCodevalancheStudioActivityGit.ts": { useCodevalancheStudioActivityGit: () => ({}) },
    "./useCodevalancheStudioNativeActivityPullRequest.ts": { useCodevalancheStudioNativeActivityPullRequest: () => ({
      phase: "ready", model: { available: true, repository: { ...repository }, pullRequest: { ...pullRequest } },
    }) },
    "./CodevalancheStudioActivitySectionFrame": {}, "./CodevalancheStudioActivityRow": {},
    "./CodevalancheStudioActivityConversationSections.tsx": {}, "./codevalancheStudioExternalLinkOpen": {},
    "./codevalancheStudioAgentCopyScope.ts": {}, "./codevalancheStudioWorkspaceRequest.ts": {},
    "@/app/_components/Spinner": {}, "@/components/ui/icons": {}, "@/components/ui/button": {},
    "@/components/ui/input": {}, "@/components/ui/textarea": {}, "@/components/ui/banner": {}, "@/components/ui/card": {},
    "@/components/ui/screen-states": {}, "@/components/ui/skeleton": {}, "@/components/ui/dropdown-menu": {},
  })
  let key: string | null = null
  function fix() {
    const section = CodevalancheStudioActivityPullRequestSection(input)
    const card = section.props.children[0].props.children[0]
    // React keeps hook state on refresh and remounts the card when its key changes.
    if (key !== card.key) { host.dispose(); host = createHookHost(); key = card.key }
    const rows = host.render(() => card.type(card.props)).props.children
    return rows.find((row: { props?: { tone?: string } }) => row?.props?.tone === "accent").props
  }
  return { input, repository, pullRequest, fix, events }
}

test("Activity Fix confirms only a composer receipt and lets the owner retry", t => {
  const { events, fix } = mount(t)
  assert.equal(fix().label, "studio.controls.git.fix")
  fix().onClick()
  assert.equal(fix().label, "studio.remaining.retry")
  const requests: Array<{ workspaceId: string; conversationId: string; pullRequestNumber: number; prompt: string }> = []
  const replies = ["draft_not_empty", "accepted", undefined]
  events.addEventListener(CODEVALANCHE_STUDIO_ACTIVITY_FIX_PULL_REQUEST_EVENT, event => {
    const detail = (event as CustomEvent).detail
    requests.push(detail)
    detail.outcome = replies.shift()
  })
  for (const label of ["studio.remaining.retry", "studio.remaining.fixRequested", "studio.remaining.retry"]) {
    fix().onClick()
    assert.equal(fix().label, label)
  }
  assert.equal(requests.length, 3)
  for (const request of requests) {
    assert.deepEqual([request.workspaceId, request.conversationId, request.pullRequestNumber], ["ws", "chat", 9])
    assert.match(request.prompt, /Fix pull request #9: Report/)
  }
})

test("Activity Fix feedback belongs to one workspace, conversation, repository and pull request", t => {
  const { events, input, repository, pullRequest, fix } = mount(t)
  events.addEventListener(CODEVALANCHE_STUDIO_ACTIVITY_FIX_PULL_REQUEST_EVENT, event => {
    ;(event as CustomEvent).detail.outcome = "accepted"
  })
  for (const change of [
    () => { input.conversationId = "other" },
    () => { input.workspaceId = "next" },
    () => { repository.owner = "other" },
    () => { repository.repository = "another" },
    () => { pullRequest.number++ },
  ]) {
    fix().onClick()
    assert.equal(fix().label, "studio.remaining.fixRequested")
    change()
    assert.equal(fix().label, "studio.controls.git.fix")
  }
})
