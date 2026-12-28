// Releasing something that may already be gone (a closed tab, a finished
// transaction) must not hide the result of the work. The failure stays visible
// in the console, by step.
export async function cleanup(step: string, run: () => unknown): Promise<void> {
  try {
    await run()
  } catch (error) {
    console.debug("[mix] " + step, error)
  }
}
