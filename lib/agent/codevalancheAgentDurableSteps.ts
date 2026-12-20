import fs from "node:fs"

/**
 * A durable write's fsync, YIELDED instead of performed.
 *
 * The durable append is a fixed sequence of writes, renames and fsyncs (the
 * crash-recovery contract rests on that order). Written as a generator that
 * yields each fsync, the sequence is the same code whoever drives it:
 *
 *  - `runCodevalancheDurableStepsSync` performs every fsync on this thread,
 *    in place: byte for byte the synchronous write it replaced, and the only
 *    driver every existing caller uses;
 *  - the streamed append's driver (codevalancheAgentDurableEventLogStreamedAppend.ts)
 *    hands the same fsync to the thread pool and resumes the sequence when it
 *    returns, so the event loop serves other work while the disk flushes.
 *
 * Nothing between two fsyncs changes: the next write, rename or removal still
 * runs only after the previous fsync completed, on this thread. An fsync that
 * fails is thrown INTO the sequence at the point it was yielded, so its
 * `try`/`finally` blocks (closing the handle, rolling the append back) run
 * exactly as when `fsyncSync` threw there.
 */
export type CodevalancheDurableFsync = { readonly fsync: number }
export type CodevalancheDurableSteps<T> = Generator<CodevalancheDurableFsync, T, void>

export function runCodevalancheDurableStepsSync<T>(steps: CodevalancheDurableSteps<T>): T {
  return continueCodevalancheDurableStepsSync(steps, steps.next())
}

/** A sequence with no fsync of its own: `run` executes when the sequence is driven. */
export function* codevalancheDurableStepsWithoutFsync<T>(run: () => T): CodevalancheDurableSteps<T> {
  yield* []
  return run()
}

/**
 * Closes a handle a sequence yielded for fsync, at once -- also when a driver
 * finished that fsync on this thread while the thread pool's copy had not
 * returned yet (`continueCodevalancheDurableStepsSync` taking a sequence over).
 * Holding such a handle open until the pool answered kept the file it had just
 * published open: Windows refuses to replace an open file (EPERM), so the next
 * append in the same turn could neither publish its lease, head or anchor nor
 * roll them back, and the journal was poisoned (probe b6, 10 Oct 2026). The
 * pool's late call is ignored; at worst it flushes a file that reused the
 * number, which an fsync cannot change.
 */
export function closeCodevalancheDurableHandle(fd: number): void {
  fs.closeSync(fd)
}

/** Finishes a sequence on this thread from wherever its driver left it. */
export function continueCodevalancheDurableStepsSync<T>(
  steps: CodevalancheDurableSteps<T>,
  from: IteratorResult<CodevalancheDurableFsync, T>,
): T {
  let result = from
  while (!result.done) {
    let failure: { error: unknown } | null = null
    try {
      fs.fsyncSync(result.value.fsync)
    } catch (error) {
      failure = { error }
    }
    result = failure ? steps.throw(failure.error) : steps.next()
  }
  return result.value
}
