import { findCodevalanchePageProposals, type PageProposal } from "./codevalanchePageProposals.ts"

/** One worker per large comparison. Never retry a failed large job on the UI thread. */
export async function comparePageSources(previous: string, next: string, signal: AbortSignal): Promise<PageProposal[] | null> {
  if (signal.aborted) return null
  if (previous.length + next.length < 256 * 1024) return findCodevalanchePageProposals(previous, next)
  const worker = new Worker(new URL("./codevalanchePageProposalWorker.ts", import.meta.url), { type: "module" })
  return new Promise(resolve => {
    function finish(value: PageProposal[] | null) {
      signal.removeEventListener("abort", cancel)
      clearTimeout(timer)
      worker.terminate()
      resolve(value)
    }
    const cancel = () => finish(null)
    const timer = setTimeout(cancel, 30_000)
    signal.addEventListener("abort", cancel, { once: true })
    worker.onmessage = ({ data }: MessageEvent<PageProposal[] | null>) => finish(data)
    worker.onerror = worker.onmessageerror = cancel
    try { worker.postMessage([previous, next]) } catch { cancel() }
  })
}
