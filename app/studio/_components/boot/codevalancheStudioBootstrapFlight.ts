import { loadCodevalancheStudioBootstrap } from './loadCodevalancheStudioBootstrap.ts'
import { createCodevalancheStudioBootstrapAnswers, type CodevalancheStudioBootstrapAnswers } from './codevalancheStudioBootstrapAnswers.ts'

type Input = Parameters<typeof loadCodevalancheStudioBootstrap>[0] & { sessionGeneration: number }
type Result = Awaited<ReturnType<typeof loadCodevalancheStudioBootstrap>>
type Entry = { key: string; controller: AbortController; result: Promise<Result> }
type Identity = Pick<Input, 'searchParams' | 'subject' | 'sessionGeneration'>

/** A single mount's prepared selection, never a persistent or cross-account cache. */
export function createCodevalancheStudioBootstrapFlight(
  { load = loadCodevalancheStudioBootstrap }: { load?: (input: Input) => Promise<Result> } = {},
) {
  let prepared: Entry | null = null
  let cancellation = 0
  const active = new Set<Entry>()
  // Speed audit item 5, review (2026-11-08): the primed read is the boot's
  // first attempt, so it reads through the same answers memo the bootstrap
  // effect retries with. Before, it read past it and the first retry asked
  // for the project list and the saved session again.
  let kept: { key: string; answers: CodevalancheStudioBootstrapAnswers } | null = null
  const key = (input: Identity) => JSON.stringify([
    input.sessionGeneration, input.subject?.tenantId, input.subject?.userId, input.searchParams.toString(),
  ])
  /** One memo per identity and route; another one, or a forgotten one, starts empty. */
  const answers = (input: Identity): CodevalancheStudioBootstrapAnswers => {
    const wanted = key(input)
    if (kept?.key !== wanted || !kept.answers.keeping()) {
      kept?.answers.forget()
      kept = { key: wanted, answers: createCodevalancheStudioBootstrapAnswers() }
    }
    return kept.answers
  }
  const stop = () => {
    cancellation++
    prepared = null
    for (const entry of active) entry.controller.abort()
    active.clear()
  }
  /** Authorization loss, an identity change or unmount: nothing prepared or kept survives. */
  const cancel = () => {
    stop()
    kept?.answers.forget()
    kept = null
  }
  const start = (input: Input): Entry => {
    const controller = new AbortController()
    const entry: Entry = { key: key(input), controller, result: load({ ...input, signal: controller.signal }) }
    active.add(entry)
    // A prepared failure remains observable by its consumer, without an
    // unhandled rejection during the independent preference read.
    void entry.result.then(() => active.delete(entry), () => active.delete(entry))
    return entry
  }
  return {
    cancel,
    answers,
    prime(input: Input) {
      if (input.signal?.aborted) return
      if (prepared?.key === key(input)) return
      stop()
      prepared = start(input.fetcher ? input : { ...input, fetcher: answers(input).read })
    },
    async load(input: Input): Promise<Result> {
      input.signal?.throwIfAborted()
      let entry = prepared
      if (!entry || entry.key !== key(input)) {
        stop()
        entry = start(input)
      }
      prepared = null
      const admittedAt = cancellation
      const abort = () => entry.controller.abort(input.signal?.reason)
      input.signal?.addEventListener('abort', abort, { once: true })
      try {
        const result = await entry.result
        input.signal?.throwIfAborted()
        entry.controller.signal.throwIfAborted()
        if (cancellation !== admittedAt) throw new DOMException('Studio bootstrap was cancelled', 'AbortError')
        return result
      } finally { input.signal?.removeEventListener('abort', abort) }
    },
  }
}
export type CodevalancheStudioBootstrapFlight = ReturnType<typeof createCodevalancheStudioBootstrapFlight>
