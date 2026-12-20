/**
 * Probe T03 (1.1.85.2): the run lifecycle is loaded while the person writes, not at Send.
 *
 * A Send starts its run only after `await import("./agentChatDesktopProtocolRunLifecycle")`
 * (`agentChatDesktopProtocolDraftActions.ts`). On a page that was still booting, that script
 * was requested at the click and waited in the WebView's six-connection queue behind the
 * boot's reads, so `POST /agent/runs` had not left 270-500 ms after Send, when the app was
 * killed and the words were lost. The box holding words is the earliest sign a Send is coming
 * that costs nothing during the boot itself: an empty box loads nothing.
 *
 * A failed load is forgotten: the Send's own import still says the task could not start and
 * gives the words back (TR-15), and the next edit tries again.
 */
export function createAgentChatRunLifecycleWarmup(load: () => Promise<unknown>) {
  let loading: Promise<unknown> | null = null
  return function warmAgentChatRunLifecycle(prompt: string) {
    if (loading || !prompt.trim()) return
    loading = load().catch(() => { loading = null })
  }
}

export const warmAgentChatDesktopProtocolRunLifecycle =
  createAgentChatRunLifecycleWarmup(() => import("./agentChatDesktopProtocolRunLifecycle"))
